use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub authority: Pubkey,
    pub usdc_mint: Pubkey,
    pub vault: Pubkey,
    pub keeper: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
    pub paused: bool,
    pub open_fee_bps: u16,
    pub close_fee_bps: u16,
    pub funding_bps_per_hour: u16,
    pub max_leverage_bps: u16,
    pub coin_oi_cap_bps: u16,
    pub total_oi_cap_bps: u16,
    pub payout_cap_bps: u16,
    pub maintenance_bps: u16,
    pub max_staleness_secs: i64,
    pub max_hold_secs: i64,
    pub total_shares: u64,
    pub lp_assets: u64,
    pub locked_margin: u64,
    pub reserved: u64,
    pub total_oi: u64,
    pub next_position_id: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub pool: Pubkey,
    pub mint: Pubkey,
    pub bump: u8,
    pub enabled: bool,
    pub spot_price: u128,
    pub twap_price: u128,
    pub updated_at: i64,
    pub open_interest: u64,
}

#[account]
#[derive(InitSpace)]
pub struct LpPosition {
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub bump: u8,
    pub shares: u64,
}

#[account]
#[derive(InitSpace)]
pub struct ShortPosition {
    pub pool: Pubkey,
    pub trader: Pubkey,
    pub mint: Pubkey,
    pub position_id: u64,
    pub bump: u8,
    pub open: bool,
    pub margin: u64,
    pub notional: u64,
    pub reserved_payout: u64,
    pub entry_price: u128,
    pub opened_at: i64,
    pub last_funding_at: i64,
    pub stop_price: u128,
    pub take_profit: u128,
    pub leverage_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct PoolConfig {
    pub open_fee_bps: u16,
    pub close_fee_bps: u16,
    pub funding_bps_per_hour: u16,
    pub max_leverage_bps: u16,
    pub coin_oi_cap_bps: u16,
    pub total_oi_cap_bps: u16,
    pub payout_cap_bps: u16,
    pub maintenance_bps: u16,
    pub max_staleness_secs: i64,
    pub max_hold_secs: i64,
}

impl PoolConfig {
    pub fn defaults() -> Self {
        Self {
            open_fee_bps: crate::math::DEFAULT_OPEN_FEE_BPS,
            close_fee_bps: crate::math::DEFAULT_CLOSE_FEE_BPS,
            funding_bps_per_hour: crate::math::DEFAULT_FUNDING_BPS_PER_HOUR,
            max_leverage_bps: crate::math::DEFAULT_MAX_LEVERAGE_BPS,
            coin_oi_cap_bps: crate::math::DEFAULT_COIN_OI_CAP_BPS,
            total_oi_cap_bps: crate::math::DEFAULT_TOTAL_OI_CAP_BPS,
            payout_cap_bps: crate::math::DEFAULT_PAYOUT_CAP_BPS,
            maintenance_bps: crate::math::DEFAULT_MAINTENANCE_BPS,
            max_staleness_secs: crate::math::DEFAULT_MAX_STALENESS_SECS,
            max_hold_secs: crate::math::DEFAULT_MAX_HOLD_SECS,
        }
    }

    pub fn validate(&self) -> Result<()> {
        require!(self.open_fee_bps <= 500, crate::error::VaultError::InvalidConfig);
        require!(self.close_fee_bps <= 500, crate::error::VaultError::InvalidConfig);
        require!(self.funding_bps_per_hour <= 100, crate::error::VaultError::InvalidConfig);
        require!(
            self.max_leverage_bps >= 10_000 && self.max_leverage_bps <= 50_000,
            crate::error::VaultError::InvalidConfig
        );
        require!(
            self.coin_oi_cap_bps > 0 && self.coin_oi_cap_bps <= 10_000,
            crate::error::VaultError::InvalidConfig
        );
        require!(
            self.total_oi_cap_bps >= self.coin_oi_cap_bps && self.total_oi_cap_bps <= 10_000,
            crate::error::VaultError::InvalidConfig
        );
        require!(
            self.payout_cap_bps > 0 && self.payout_cap_bps <= 20_000,
            crate::error::VaultError::InvalidConfig
        );
        require!(self.maintenance_bps <= 5_000, crate::error::VaultError::InvalidConfig);
        require!(
            self.max_staleness_secs >= 5 && self.max_staleness_secs <= 3_600,
            crate::error::VaultError::InvalidConfig
        );
        require!(
            self.max_hold_secs >= 60 && self.max_hold_secs <= 30 * 24 * 3_600,
            crate::error::VaultError::InvalidConfig
        );
        Ok(())
    }
}
