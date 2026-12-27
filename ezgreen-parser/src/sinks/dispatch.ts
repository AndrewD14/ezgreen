import type { ReadingSink } from "./sink.js";

export async function dispatchToSinks(
  sinks: readonly ReadingSink[],
  write: (sink: ReadingSink) => Promise<void> | void,
): Promise<void>
{
  for(const sink of sinks) await write(sink);
}
