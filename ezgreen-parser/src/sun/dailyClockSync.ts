export function millisecondsUntilNextClockSync(now: Date): number
{
  if(!Number.isFinite(now.getTime())) throw new Error("Invalid clock-sync time");

  const next = new Date(now);
  next.setUTCHours(6, 0, 0, 0);
  if(next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}
