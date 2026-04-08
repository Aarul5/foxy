import {
  MaskoCollection,
  MaskoItem,
  MascotConfig,
  MascotNode,
  MascotEdge,
  MascotAssets,
} from '../shared/types';

/**
 * Converts a Masko.ai JSON export into Notchy's MascotConfig format.
 *
 * Masko items come in two flavours:
 *   - State items: have `image`/`transparent_image`, name is a single state ("Idle", "Working")
 *   - Transition items: have `animations`, name is "Source → Target" ("Working → Thinking")
 */
export function importMaskoCollection(raw: MaskoCollection): MascotConfig {
  const collectionName = raw.collection || 'Imported Mascot';
  const items = raw.items || [];

  // Separate states from transitions
  const stateItems: MaskoItem[] = [];
  const transitionItems: MaskoItem[] = [];

  for (const item of items) {
    if (item.name.includes('\u2192') || item.name.includes('→')) {
      transitionItems.push(item);
    } else {
      stateItems.push(item);
    }
  }

  // Build nodes from state items
  const nodes: MascotNode[] = stateItems.map((item) => {
    const id = nameToId(item.name);
    return {
      id,
      name: item.name,
      transparentThumbnailUrl: item.transparent_image || item.image,
      assets: {
        image: item.image,
        transparentImage: item.transparent_image,
      },
    };
  });

  // Ensure we have at least the 4 core states
  const coreStates = ['idle', 'working', 'thinking', 'needs-attention'];
  for (const coreId of coreStates) {
    if (!nodes.find((n) => n.id === coreId)) {
      // Check if a transition mentions this state
      const coreName = idToName(coreId);
      const mentioned = transitionItems.some((t) => {
        const parts = parseTransitionName(t.name);
        return parts && (nameToId(parts.source) === coreId || nameToId(parts.target) === coreId);
      });
      if (mentioned) {
        nodes.push({ id: coreId, name: coreName });
      }
    }
  }

  // Build edges from transition items
  const edges: MascotEdge[] = transitionItems.map((item, index) => {
    const parts = parseTransitionName(item.name);
    if (!parts) {
      return null;
    }

    const sourceId = nameToId(parts.source);
    const targetId = nameToId(parts.target);
    const anim = item.animations?.[0];

    const assets: MascotAssets = {
      transparentImage: item.transparent_image,
    };
    if (anim) {
      assets.video = anim.video;
      assets.transparentVideoWebm = anim.transparent_video_webm;
      assets.transparentVideoMov = anim.transparent_video_mov;
      assets.transparentVideoAndroid = anim.transparent_video_android;
    }

    return {
      id: `${sourceId}-to-${targetId}`,
      source: sourceId,
      target: targetId,
      isLoop: false,
      conditions: buildConditionsForTransition(sourceId, targetId),
      assets,
      videos: anim
        ? { webm: anim.transparent_video_webm, hevc: anim.transparent_video_mov }
        : undefined,
      priority: computePriority(sourceId, targetId),
    } as MascotEdge;
  }).filter(Boolean) as MascotEdge[];

  // Determine initial node (prefer idle)
  const initialNode = nodes.find((n) => n.id === 'idle')?.id || nodes[0]?.id || 'idle';

  const config: MascotConfig = {
    version: '2.0',
    name: collectionName,
    initialNode,
    autoPlay: true,
    nodes,
    edges,
    inputs: [],
    sourceFormat: 'masko',
    rawMaskoJson: raw,
  };

  return config;
}

/** Parse "Working → Thinking" into { source: "Working", target: "Thinking" } */
function parseTransitionName(name: string): { source: string; target: string } | null {
  // Try Unicode arrow first, then ASCII
  const separators = [' → ', ' -> ', '→', '->'];
  for (const sep of separators) {
    const idx = name.indexOf(sep);
    if (idx > 0) {
      return {
        source: name.slice(0, idx).trim(),
        target: name.slice(idx + sep.length).trim(),
      };
    }
  }
  return null;
}

/** Convert display name to kebab-case ID: "Needs Attention" → "needs-attention" */
function nameToId(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-');
}

/** Convert kebab-case ID back to display name: "needs-attention" → "Needs Attention" */
function idToName(id: string): string {
  return id
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Build state machine conditions for a transition.
 * Maps Masko states to system inputs.
 */
function buildConditionsForTransition(sourceId: string, targetId: string) {
  const targetConditions = stateToConditions(targetId);
  // The engine already knows we're in the source node, so we only need target conditions
  return targetConditions;
}

function stateToConditions(stateId: string) {
  switch (stateId) {
    case 'idle':
      return [{ input: 'agent::isIdle', op: '==' as const, value: true }];
    case 'working':
      return [{ input: 'agent::isWorking', op: '==' as const, value: true }];
    case 'thinking':
      // Thinking = working but not actively using tools (slight variant)
      return [{ input: 'agent::isWorking', op: '==' as const, value: true }];
    case 'needs-attention':
      return [{ input: 'agent::isAlert', op: '==' as const, value: true }];
    case 'compacting':
      return [{ input: 'agent::isCompacting', op: '==' as const, value: true }];
    default:
      return [{ input: 'agent::isIdle', op: '==' as const, value: true }];
  }
}

/** Higher priority for alert transitions, lower for idle */
function computePriority(sourceId: string, targetId: string): number {
  const priorityMap: Record<string, number> = {
    'needs-attention': 20,
    'compacting': 15,
    'working': 10,
    'thinking': 10,
    'idle': 5,
  };
  return priorityMap[targetId] || 5;
}
