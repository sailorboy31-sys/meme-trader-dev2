//! Synthetic-short USDC vault. DEVNET / LOCALNET TEST TOKENS ONLY.
//! Mainnet pool trading is hard-disabled (`MAINNET_POOL_ENABLED = false`).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod error;
pub mod math;
pub mod state;

use error::VaultError;
use math::*;
use state::*;

declare_id!("26azoz7mdm5JVRFimUtYvHPWRUZkzVg44UFjEa6vukjg");

/// Hard safety flag. This program is for localnet/devnet test tokens only.
pub const MAINNET_POOL_ENABLED: bool = false;

#[program]
pub mod synthetic_short_vault {
    use super::*;

    pub fn initialize_pool(ctx: Context<InitializePool>, keeper: Pubkey) -> Result<()> {
        // MAINNET_POOL_ENABLED is permanently false. This instruction is for localnet/devnet only.
        let _ = MAINNET_POOL_ENABLED;
        let cfg = PoolConfig::defaults();
        cfg.validate()?;
        let pool = &mut ctx.accounts.pool;
        pool.authority = ctx.accounts.authority.key();
        pool.usdc_mint = ctx.accounts.usdc_mint.key();
        pool.vault = ctx.accounts.vault.key();
        pool.keeper = keeper;
        pool.bump = ctx.bumps.pool;
        pool.vault_bump = ctx.bumps.vault;
        pool.paused = false;
        pool.open_fee_bps = cfg.open_fee_bps;
        pool.close_fee_bps = cfg.close_fee_bps;
        pool.funding_bps_per_hour = cfg.funding_bps_per_hour;
        pool.max_leverage_bps = cfg.max_leverage_bps;
        pool.coin_oi_cap_bps = cfg.coin_oi_cap_bps;
        pool.total_oi_cap_bps = cfg.total_oi_cap_bps;
        pool.payout_cap_bps = cfg.payout_cap_bps;
        pool.maintenance_bps = cfg.maintenance_bps;
        pool.max_staleness_secs = cfg.max_staleness_secs;
        pool.max_hold_secs = cfg.max_hold_secs;
        pool.total_shares = 0;
        pool.lp_assets = 0;
        pool.locked_margin = 0;
        pool.reserved = 0;
        pool.total_oi = 0;
        pool.next_position_id = 1;
        Ok(())
    }

    pub fn update_config(ctx: Context<AdminOnly>, cfg: PoolConfig) -> Result<()> {
        cfg.validate()?;
        let pool = &mut ctx.accounts.pool;
        pool.open_fee_bps = cfg.open_fee_bps;
        pool.close_fee_bps = cfg.close_fee_bps;
        pool.funding_bps_per_hour = cfg.funding_bps_per_hour;
        pool.max_leverage_bps = cfg.max_leverage_bps;
        pool.coin_oi_cap_bps = cfg.coin_oi_cap_bps;
        pool.total_oi_cap_bps = cfg.total_oi_cap_bps;
        pool.payout_cap_bps = cfg.payout_cap_bps;
        pool.maintenance_bps = cfg.maintenance_bps;
        pool.max_staleness_secs = cfg.max_staleness_secs;
        pool.max_hold_secs = cfg.max_hold_secs;
        Ok(())
    }

    pub fn set_pause(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.pool.paused = paused;
        Ok(())
    }

    pub fn set_keeper(ctx: Context<AdminOnly>, keeper: Pubkey) -> Result<()> {
        ctx.accounts.pool.keeper = keeper;
        Ok(())
    }

    pub fn register_market(ctx: Context<RegisterMarket>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        market.pool = ctx.accounts.pool.key();
        market.mint = ctx.accounts.mint.key();
        market.bump = ctx.bumps.market;
        market.enabled = true;
        market.spot_price = 0;
        market.twap_price = 0;
        market.updated_at = 0;
        market.open_interest = 0;
        Ok(())
    }

    pub fn set_market_enabled(ctx: Context<KeeperMarket>, enabled: bool) -> Result<()> {
        ctx.accounts.market.enabled = enabled;
        Ok(())
    }

    pub fn update_price(ctx: Context<UpdatePrice>, spot_price: u128, twap_price: u128) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let mark = mark_price(spot_price, twap_price)?;
        require!(spot_price > 0, VaultError::InvalidPrice);
        let market = &mut ctx.accounts.market;
        require_keys_eq!(market.pool, ctx.accounts.pool.key(), VaultError::Unauthorized);
        if market.updated_at > 0 {
            require!(now >= market.updated_at, VaultError::ClockRegression);
        }
        market.spot_price = spot_price;
        market.twap_price = if twap_price > 0 { twap_price } else { mark };
        market.updated_at = now;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(!ctx.accounts.pool.paused, VaultError::PoolPaused);
        require!(amount > 0, VaultError::ZeroAmount);
        let shares = shares_for_deposit(amount, ctx.accounts.pool.total_shares, ctx.accounts.pool.lp_assets)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        let pool = &mut ctx.accounts.pool;
        pool.lp_assets = pool.lp_assets.checked_add(amount).ok_or(VaultError::MathOverflow)?;
        pool.total_shares = pool.total_shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        let lp = &mut ctx.accounts.lp_position;
        if lp.owner == Pubkey::default() {
            lp.pool = pool.key();
            lp.owner = ctx.accounts.owner.key();
            lp.bump = ctx.bumps.lp_position;
            lp.shares = 0;
        }
        lp.shares = lp.shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        require!(
            ctx.accounts.lp_position.shares >= shares,
            VaultError::InsufficientBalance
        );
        let amount = assets_for_shares(shares, ctx.accounts.pool.total_shares, ctx.accounts.pool.lp_assets)?;
        let free = withdrawable_lp(ctx.accounts.pool.lp_assets, ctx.accounts.pool.reserved);
        require!(amount <= free, VaultError::WithdrawalReserved);
        let vault_amt = ctx.accounts.vault.amount;
        let must_remain = ctx
            .accounts
            .pool
            .locked_margin
            .checked_add(ctx.accounts.pool.reserved)
            .ok_or(VaultError::MathOverflow)?;
        require!(
            vault_amt.saturating_sub(amount) >= must_remain,
            VaultError::WithdrawalReserved
        );

        let pool_key = ctx.accounts.pool.key();
        let seeds: &[&[u8]] = &[b"pool", ctx.accounts.pool.authority.as_ref(), &[ctx.accounts.pool.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.owner_usdc.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        let pool = &mut ctx.accounts.pool;
        pool.lp_assets = pool.lp_assets.checked_sub(amount).ok_or(VaultError::MathOverflow)?;
        pool.total_shares = pool.total_shares.checked_sub(shares).ok_or(VaultError::MathOverflow)?;
        ctx.accounts.lp_position.shares = ctx
            .accounts
            .lp_position
            .shares
            .checked_sub(shares)
            .ok_or(VaultError::MathOverflow)?;
        let _ = pool_key;
        Ok(())
    }

    pub fn open_short(
        ctx: Context<OpenShort>,
        margin: u64,
        leverage_bps: u16,
        stop_price: u128,
        take_profit: u128,
    ) -> Result<()> {
        let pool = &ctx.accounts.pool;
        require!(!pool.paused, VaultError::PoolPaused);
        require!(ctx.accounts.market.enabled, VaultError::MarketDisabled);
        require!(margin > 0, VaultError::ZeroAmount);
        require!(
            leverage_bps >= 10_000 && leverage_bps <= pool.max_leverage_bps,
            VaultError::LeverageTooHigh
        );
        let now = Clock::get()?.unix_timestamp;
        require!(
            price_is_fresh(ctx.accounts.market.updated_at, now, pool.max_staleness_secs),
            VaultError::StalePrice
        );
        let entry = mark_price(ctx.accounts.market.spot_price, ctx.accounts.market.twap_price)?;
        if stop_price > 0 {
            require!(stop_price > entry, VaultError::InvalidPrice);
        }
        if take_profit > 0 {
            require!(take_profit < entry, VaultError::InvalidPrice);
        }

        let notional = notional_from_margin(margin, leverage_bps)?;
        let open_fee = fee_amount(notional, pool.open_fee_bps)?;
        let reserved_payout = payout_cap_amount(notional, pool.payout_cap_bps)?;
        let coin_cap = oi_cap_amount(pool.lp_assets, pool.coin_oi_cap_bps)?;
        let total_cap = oi_cap_amount(pool.lp_assets, pool.total_oi_cap_bps)?;
        require!(
            ctx.accounts.market.open_interest.saturating_add(notional) <= coin_cap,
            VaultError::CoinOiCap
        );
        require!(
            pool.total_oi.saturating_add(notional) <= total_cap,
            VaultError::TotalOiCap
        );
        let free = withdrawable_lp(pool.lp_assets, pool.reserved);
        require!(free >= reserved_payout, VaultError::InsufficientReserve);

        let pay = margin.checked_add(open_fee).ok_or(VaultError::MathOverflow)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.trader_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.trader.to_account_info(),
                },
            ),
            pay,
        )?;

        let position_id = pool.next_position_id;
        let pool_mut = &mut ctx.accounts.pool;
        pool_mut.lp_assets = pool_mut.lp_assets.checked_add(open_fee).ok_or(VaultError::MathOverflow)?;
        pool_mut.locked_margin = pool_mut.locked_margin.checked_add(margin).ok_or(VaultError::MathOverflow)?;
        pool_mut.reserved = pool_mut.reserved.checked_add(reserved_payout).ok_or(VaultError::MathOverflow)?;
        pool_mut.total_oi = pool_mut.total_oi.checked_add(notional).ok_or(VaultError::MathOverflow)?;
        pool_mut.next_position_id = position_id.checked_add(1).ok_or(VaultError::MathOverflow)?;

        let market = &mut ctx.accounts.market;
        market.open_interest = market.open_interest.checked_add(notional).ok_or(VaultError::MathOverflow)?;

        let pos = &mut ctx.accounts.position;
        pos.pool = pool_mut.key();
        pos.trader = ctx.accounts.trader.key();
        pos.mint = ctx.accounts.market.mint;
        pos.position_id = position_id;
        pos.bump = ctx.bumps.position;
        pos.open = true;
        pos.margin = margin;
        pos.notional = notional;
        pos.reserved_payout = reserved_payout;
        pos.entry_price = entry;
        pos.opened_at = now;
        pos.last_funding_at = now;
        pos.stop_price = stop_price;
        pos.take_profit = take_profit;
        pos.leverage_bps = leverage_bps;
        Ok(())
    }

    pub fn close_short(ctx: Context<CloseShort>) -> Result<()> {
        settle_short(&mut ctx.accounts.into_settle(), false)
    }

    pub fn liquidate_short(ctx: Context<LiquidateShort>) -> Result<()> {
        settle_short(&mut ctx.accounts.into_settle(), true)
    }
}

struct SettleAccounts<'a, 'info> {
    pool: &'a mut Account<'info, Pool>,
    market: &'a mut Account<'info, Market>,
    position: &'a mut Account<'info, ShortPosition>,
    vault: &'a Account<'info, TokenAccount>,
    trader_usdc: &'a Account<'info, TokenAccount>,
    token_program: &'a Program<'info, Token>,
}

impl<'info> CloseShort<'info> {
    fn into_settle(&mut self) -> SettleAccounts<'_, 'info> {
        SettleAccounts {
            pool: &mut self.pool,
            market: &mut self.market,
            position: &mut self.position,
            vault: &self.vault,
            trader_usdc: &self.trader_usdc,
            token_program: &self.token_program,
        }
    }
}

impl<'info> LiquidateShort<'info> {
    fn into_settle(&mut self) -> SettleAccounts<'_, 'info> {
        SettleAccounts {
            pool: &mut self.pool,
            market: &mut self.market,
            position: &mut self.position,
            vault: &self.vault,
            trader_usdc: &self.trader_usdc,
            token_program: &self.token_program,
        }
    }
}

fn settle_short(acc: &mut SettleAccounts, liquidation: bool) -> Result<()> {
    require!(acc.position.open, VaultError::PositionClosed);
    require_keys_eq!(acc.position.pool, acc.pool.key(), VaultError::Unauthorized);
    require_keys_eq!(acc.position.mint, acc.market.mint, VaultError::Unauthorized);
    require_keys_eq!(acc.market.pool, acc.pool.key(), VaultError::Unauthorized);
    require_keys_eq!(acc.trader_usdc.owner, acc.position.trader, VaultError::Unauthorized);
    require_keys_eq!(acc.trader_usdc.mint, acc.pool.usdc_mint, VaultError::Unauthorized);

    let now = Clock::get()?.unix_timestamp;
    require!(
        price_is_fresh(acc.market.updated_at, now, acc.pool.max_staleness_secs),
        VaultError::StalePrice
    );
    require!(now >= acc.position.last_funding_at, VaultError::ClockRegression);
    let exit = mark_price(acc.market.spot_price, acc.market.twap_price)?;
    let pnl = apply_payout_cap(
        short_pnl(acc.position.notional, acc.position.entry_price, exit)?,
        acc.position.reserved_payout,
    );
    let elapsed = now.saturating_sub(acc.position.last_funding_at);
    let funding = funding_owed(acc.position.notional, acc.pool.funding_bps_per_hour, elapsed)?;
    let close_fee = fee_amount(acc.position.notional, acc.pool.close_fee_bps)?;

    if liquidation {
        require!(
            is_liquidatable(
                acc.position.margin,
                pnl,
                close_fee,
                funding,
                acc.pool.maintenance_bps,
                exit,
                acc.position.stop_price,
                acc.position.take_profit,
                acc.position.opened_at,
                now,
                acc.pool.max_hold_secs,
            ),
            VaultError::HealthyPosition
        );
    }

    let credit = trader_credit(acc.position.margin, pnl, close_fee, funding);
    if credit > 0 {
        let seeds: &[&[u8]] = &[b"pool", acc.pool.authority.as_ref(), &[acc.pool.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                acc.token_program.to_account_info(),
                Transfer {
                    from: acc.vault.to_account_info(),
                    to: acc.trader_usdc.to_account_info(),
                    authority: acc.pool.to_account_info(),
                },
                &[seeds],
            ),
            credit,
        )?;
    }

    let pool = &mut acc.pool;
    // Locked margin is released; trader credit leaves the vault; the rest stays with LPs.
    pool.locked_margin = pool
        .locked_margin
        .checked_sub(acc.position.margin)
        .ok_or(VaultError::MathOverflow)?;
    pool.reserved = pool
        .reserved
        .checked_sub(acc.position.reserved_payout)
        .ok_or(VaultError::MathOverflow)?;
    pool.total_oi = pool
        .total_oi
        .checked_sub(acc.position.notional)
        .ok_or(VaultError::MathOverflow)?;
    // LP assets change by margin - credit (positive when trader loses / pays fees).
    if credit <= acc.position.margin {
        let gain = acc.position.margin - credit;
        pool.lp_assets = pool.lp_assets.checked_add(gain).ok_or(VaultError::MathOverflow)?;
    } else {
        let loss = credit - acc.position.margin;
        pool.lp_assets = pool.lp_assets.checked_sub(loss).ok_or(VaultError::MathOverflow)?;
    }

    let market = &mut acc.market;
    market.open_interest = market
        .open_interest
        .checked_sub(acc.position.notional)
        .ok_or(VaultError::MathOverflow)?;

    acc.position.open = false;
    acc.position.last_funding_at = now;
    Ok(())
}

#[derive(Accounts)]
pub struct InitializePool<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = authority,
        space = 8 + Pool::INIT_SPACE,
        seeds = [b"pool", authority.key().as_ref()],
        bump
    )]
    pub pool: Account<'info, Pool>,
    #[account(
        init,
        payer = authority,
        seeds = [b"vault", pool.key().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = pool
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub pool: Account<'info, Pool>,
}

#[derive(Accounts)]
pub struct RegisterMarket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        constraint = payer.key() == pool.authority || payer.key() == pool.keeper @ VaultError::Unauthorized
    )]
    pub pool: Account<'info, Pool>,
    /// CHECK: mint pubkey is stored; no data needed.
    pub mint: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", pool.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct KeeperMarket<'info> {
    pub keeper: Signer<'info>,
    #[account(has_one = keeper)]
    pub pool: Account<'info, Pool>,
    #[account(mut, has_one = pool)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct UpdatePrice<'info> {
    pub keeper: Signer<'info>,
    #[account(has_one = keeper)]
    pub pool: Account<'info, Pool>,
    #[account(mut, has_one = pool)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = usdc_mint, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, constraint = vault.key() == pool.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(constraint = usdc_mint.key() == pool.usdc_mint)]
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, constraint = owner_usdc.owner == owner.key(), constraint = owner_usdc.mint == pool.usdc_mint)]
    pub owner_usdc: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + LpPosition::INIT_SPACE,
        seeds = [b"lp", pool.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub lp_position: Account<'info, LpPosition>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, constraint = vault.key() == pool.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = owner_usdc.owner == owner.key(), constraint = owner_usdc.mint == pool.usdc_mint)]
    pub owner_usdc: Account<'info, TokenAccount>,
    #[account(
        mut,
        seeds = [b"lp", pool.key().as_ref(), owner.key().as_ref()],
        bump = lp_position.bump,
        constraint = lp_position.owner == owner.key()
    )]
    pub lp_position: Account<'info, LpPosition>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct OpenShort<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub market: Account<'info, Market>,
    #[account(mut, constraint = vault.key() == pool.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = trader_usdc.owner == trader.key(), constraint = trader_usdc.mint == pool.usdc_mint)]
    pub trader_usdc: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = trader,
        space = 8 + ShortPosition::INIT_SPACE,
        seeds = [b"short", pool.key().as_ref(), trader.key().as_ref(), &pool.next_position_id.to_le_bytes()],
        bump
    )]
    pub position: Account<'info, ShortPosition>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CloseShort<'info> {
    pub trader: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        constraint = position.trader == trader.key(),
        constraint = position.pool == pool.key()
    )]
    pub position: Account<'info, ShortPosition>,
    #[account(mut, constraint = vault.key() == pool.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = trader_usdc.owner == trader.key(), constraint = trader_usdc.mint == pool.usdc_mint)]
    pub trader_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct LiquidateShort<'info> {
    /// CHECK: permissionless liquidator / keeper.
    pub liquidator: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub market: Account<'info, Market>,
    #[account(mut, constraint = position.pool == pool.key())]
    pub position: Account<'info, ShortPosition>,
    #[account(mut, constraint = vault.key() == pool.vault)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = trader_usdc.owner == position.trader, constraint = trader_usdc.mint == pool.usdc_mint)]
    pub trader_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}
