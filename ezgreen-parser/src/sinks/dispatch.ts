import type { ReadingSink } from "./sink.js";

export async function dispatchToSinks(
  sinks: readonly ReadingSink[],
  write: (sink: ReadingSink) => Promise<void | boolean> | void | boolean,
): Promise<void>
{
  for(const sink of sinks)
  {
    if(await write(sink) === false) return;
  }
}
