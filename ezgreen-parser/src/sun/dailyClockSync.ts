export function millisecondsUntilNextClockSync(now: Date): number
{
  if(!Number.isFinite(now.getTime())) throw new Error("Invalid clock-sync time");

  const next = new Date(now);
  next.setHours(2, 0, 0, 0);
  if(next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}
