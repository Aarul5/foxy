async function collect(iterable) {
  const outputs = [];
  for await (const output of iterable) outputs.push(output);
  return outputs;
}

async function captureError(iterable) {
  try {
    await collect(iterable);
    return null;
  } catch (error) {
    return error;
  }
}

async function exerciseStreamContract({
  happy,
  abort,
  failure,
  isFinal,
}) {
  const happyOutputs = await collect(happy.iterable);

  const abortIterator = abort.iterable[Symbol.asyncIterator]();
  const firstBeforeAbort = await abortIterator.next();
  abort.controller.abort();
  let abortError = null;
  try {
    await abortIterator.next();
  } catch (error) {
    abortError = error;
  }

  const failureError = await captureError(failure.iterable);

  return {
    happyOutputs,
    finalCount: happyOutputs.filter(isFinal).length,
    firstBeforeAbort: firstBeforeAbort.value,
    abortError,
    failureError,
  };
}

function telemetryHasContentFields(value) {
  const banned = new Set(["transcript", "text", "data", "audio", "secret"]);
  const visit = (current) => {
    if (!current || typeof current !== "object") return false;
    for (const [key, child] of Object.entries(current)) {
      if (banned.has(key.toLowerCase())) return true;
      if (visit(child)) return true;
    }
    return false;
  };
  return visit(value);
}

module.exports = {
  collect,
  captureError,
  exerciseStreamContract,
  telemetryHasContentFields,
};
