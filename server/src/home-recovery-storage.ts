/** The host's copy of Home's recovery secret (an account copy and a passkey copy) under its keyring's enrollment id. */
export const HOME_RECOVERY_SLOT = 'home_recovery_backup';
export interface RecoveryBackup { enrollment: string; hosted?: string; passkey?: string }
