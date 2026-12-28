/**
 * @fileoverview Recovery Services Module
 * @description Centralized recovery and refund operations for cross-chain bridge
 *              Consistent behavior across Ethereum, Solana, and Stellar
 */

// Export interface definitions
export * from './IRecoveryService.js';

// Export chain-specific handlers
export { EthereumRecoveryHandler } from './ethereum/EthereumRecoveryHandler.js';
export { StellarRecoveryHandler } from './stellar/StellarRecoveryHandler.js';

// Export orchestrator, lease store, and service
export { RecoveryOrchestrator } from './RecoveryOrchestrator.js';
export { RecoveryLeaseStore } from './RecoveryLeaseStore.js';
export type { RecoveryLease, RecoveryLeaseStoreOptions } from './RecoveryLeaseStore.js';
export { RecoveryAttemptStore } from './RecoveryAttemptStore.js';
export type {
  RecoveryAttemptOutcome,
  RecoveryAttemptRecord,
  RecoveryAttemptStoreOptions,
} from './RecoveryAttemptStore.js';
export { RecoveryService } from './RecoveryService.js';
export type { RecoveryServiceOptions } from './RecoveryService.js';

// Stage budgets for per-stage timeout control
export {
  withStageBudget,
  validateStageBudgets,
  StageTimeoutError,
  isPostBroadcastStage,
  DEFAULT_STAGE_BUDGETS,
  STAGE_BUDGET_FLOORS,
} from './RecoveryStageBudgets.js';
export type {
  RecoveryStage,
  StageBudgets,
  BudgetValidationResult,
} from './RecoveryStageBudgets.js';
