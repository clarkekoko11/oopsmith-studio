// Reads how much of each Claude account's plan is used (the same numbers as Claude Code's /usage screen), so the
// top-bar meter always has a percentage. Claude's rate-limit events only carry one when an account is close to its
// limit; the rest of the time they just say "allowed". Asking costs no usage (no prompt is sent).
import { homedir } from 'node:os';
import type { UsageState } from '../shared/types';
import { profileEnv } from './profiles';
import { agentEnv, claudeExecutable, idleInput, loadSdk } from './sdk';

type Window = { utilization: number | null; resets_at: string | null } | null | undefined;
const frac = (w: Window) => (w && typeof w.utilization === 'number' ? Math.max(0, w.utilization) / 100 : undefined);
const secs = (w: Window) => {
  const t = w?.resets_at ? Date.parse(w.resets_at) : NaN;
  return Number.isFinite(t) ? Math.round(t / 1000) : undefined;
};

/** null = no plan numbers for this account (not signed in, an API key, or Claude Code didn't answer). */
export async function readPlanUsage(profile = ''): Promise<UsageState | null> {
  try {
    const { query } = await loadSdk();
    const input = idleInput<never>();
    const q = query({
      prompt: input.stream,
      options: {
        cwd: homedir(),
        env: agentEnv(profileEnv(profile)),
        pathToClaudeCodeExecutable: claudeExecutable(),
        settingSources: [],
        persistSession: false,
      },
    });
    try {
      const r = await Promise.race([
        q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Timed out talking to Claude Code')), 45000)),
      ]);
      const rl = r?.rate_limits_available ? r.rate_limits : null;
      if (!rl) return null;
      const session = frac(rl.five_hour);
      const week = frac(rl.seven_day);
      if (session === undefined && week === undefined) return null;
      return {
        profile,
        utilization: session ?? week,
        window: session !== undefined ? 'five_hour' : 'seven_day',
        resetsAt: session !== undefined ? secs(rl.five_hour) : secs(rl.seven_day),
        weekUtilization: week,
        weekResetsAt: secs(rl.seven_day),
        polled: true,
      };
    } finally {
      input.close();
      q.close();
    }
  } catch {
    return null;
  }
}
