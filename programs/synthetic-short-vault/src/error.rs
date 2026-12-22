use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("Checked arithmetic overflow or invalid division")]
    MathOverflow,
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("Invalid pool configuration")]
    InvalidConfig,
    #[msg("Price out of supported range")]
    InvalidPrice,
    #[msg("Signer is not authorized")]
    Unauthorized,
    #[msg("Not enough tokens")]
    InsufficientBalance,
    #[msg("Amount too small after rounding")]
    AmountTooSmall,
    #[msg("Oracle price is stale or timestamp is in the future")]
    StalePrice,
    #[msg("Pool is paused")]
    PoolPaused,
    #[msg("Leverage exceeds the pool maximum")]
    LeverageTooHigh,
    #[msg("Per-coin open interest cap exceeded")]
    CoinOiCap,
    #[msg("Total open interest cap exceeded")]
    TotalOiCap,
    #[msg("Vault cannot reserve the maximum payout for this short")]
    InsufficientReserve,
    #[msg("Withdrawal would use funds reserved for open shorts")]
    WithdrawalReserved,
    #[msg("Position is not open")]
    PositionClosed,
    #[msg("Position is not liquidatable")]
    HealthyPosition,
    #[msg("Market is disabled")]
    MarketDisabled,
    #[msg("Clock moved backwards")]
    ClockRegression,
    #[msg("Mainnet is disabled for this program")]
    MainnetDisabled,
}
