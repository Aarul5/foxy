// Foxy Agent — meeting prep public API.
export {
  MeetingPrepService,
  buildPrepPrompt,
  selectDueForPrep,
  PREP_SCHEMA,
} from "./prep-service";
export type { PrepMeeting, PrepAttendee, PrepBrief } from "./prep-service";
export {
  PREP_READ_TOOLS,
  PREP_SYSTEM,
  PREP_MODEL,
  PREP_MAX_TURNS,
} from "./grounding";
export {
  buildPrepMarkdown,
  buildPrepFilename,
  buildPrepSummary,
  buildPrepConfirm,
  slugify,
  timeStamp,
} from "./prep-writer";
