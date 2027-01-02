// The rule deploy-live.ps1 / recover-live.ps1 apply to the Guardian when they put a version back
// (DisableGuardianIfOld): the Guardian is turned off only for a version that predates its runtime,
// 3.17 (major.minor; a pre-release tag is ignored). Pure, so test/rollback-rule.test.ts can check
// it against the script's own PowerShell for every version the rehearsals use.
export function guardianKeptOnRollback(version: string): boolean {
  const [major = 0, minor = 0] = version.split('-')[0]!.split('.').map(Number);
  return major > 3 || (major === 3 && minor >= 17);
}
