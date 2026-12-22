//! Pure settlement math for the synthetic-short vault.
//! Prices are USD per whole token scaled by `PRICE_SCALE` (1e12).
//! USDC amounts are token base units (6 decimals).

use anchor_lang::prelude::*;

use crate::error::VaultError;

pub const BPS: u64 = 10_000;
pub const PRICE_SCALE: u128 = 1_000_000_000_000;
pub const HOUR_SECS: i64 = 3_600;
pub const USDC_UNIT: u64 = 1_000_000;

pub const DEFAULT_OPEN_FEE_BPS: u16 = 40; // 0.40%
pub const DEFAULT_CLOSE_FEE_BPS: u16 = 40;
pub const DEFAULT_FUNDING_BPS_PER_HOUR: u16 = 1; // 0.010%/hr
pub const DEFAULT_MAX_LEVERAGE_BPS: u16 = 20_000; // 2x
pub const DEFAULT_COIN_OI_CAP_BPS: u16 = 2_000; // 20%
pub const DEFAULT_TOTAL_OI_CAP_BPS: u16 = 5_000; // 50%
pub const DEFAULT_PAYOUT_CAP_BPS: u16 = 10_000; // 1x notional
pub const DEFAULT_MAINTENANCE_BPS: u16 = 500; // 5% of initial margin
pub const DEFAULT_MAX_STALENESS_SECS: i64 = 90;
pub const DEFAULT_MAX_HOLD_SECS: i64 = 7 * 24 * 3_600;

pub fn ceil_div(a: u128, b: u128) -> Result<u128> {
    require!(b > 0, VaultError::MathOverflow);
    Ok(a.checked_add(b - 1).ok_or(VaultError::MathOverflow)? / b)
}

pub fn notional_from_margin(margin: u64, leverage_bps: u16) -> Result<u64> {
    require!(margin > 0, VaultError::ZeroAmount);
    require!(leverage_bps >= 10_000, VaultError::InvalidConfig);
    let n = (margin as u128)
        .checked_mul(leverage_bps as u128)
        .ok_or(VaultError::MathOverflow)?
        / BPS as u128;
    u64::try_from(n).map_err(|_| VaultError::MathOverflow.into())
}

pub fn fee_amount(notional: u64, fee_bps: u16) -> Result<u64> {
    let n = ceil_div(
        (notional as u128)
            .checked_mul(fee_bps as u128)
            .ok_or(VaultError::MathOverflow)?,
        BPS as u128,
    )?;
    u64::try_from(n).map_err(|_| VaultError::MathOverflow.into())
}

pub fn funding_owed(notional: u64, funding_bps_per_hour: u16, elapsed_secs: i64) -> Result<u64> {
    if elapsed_secs <= 0 || funding_bps_per_hour == 0 || notional == 0 {
        return Ok(0);
    }
    let num = (notional as u128)
        .checked_mul(funding_bps_per_hour as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_mul(elapsed_secs as u128)
        .ok_or(VaultError::MathOverflow)?;
    let den = (BPS as u128)
        .checked_mul(HOUR_SECS as u128)
        .ok_or(VaultError::MathOverflow)?;
    let n = ceil_div(num, den)?;
    u64::try_from(n).map_err(|_| VaultError::MathOverflow.into())
}

pub fn payout_cap_amount(notional: u64, payout_cap_bps: u16) -> Result<u64> {
    let n = (notional as u128)
        .checked_mul(payout_cap_bps as u128)
        .ok_or(VaultError::MathOverflow)?
        / BPS as u128;
    u64::try_from(n).map_err(|_| VaultError::MathOverflow.into())
}

/// Short P&L in USDC base units. Positive = trader profit (price fell).
pub fn short_pnl(notional: u64, entry: u128, exit: u128) -> Result<i128> {
    require!(entry > 0 && exit > 0, VaultError::InvalidPrice);
    let delta = (entry as i128)
        .checked_sub(exit as i128)
        .ok_or(VaultError::MathOverflow)?;
    let raw = (notional as i128)
        .checked_mul(delta)
        .ok_or(VaultError::MathOverflow)?
        / (entry as i128);
    Ok(raw)
}

pub fn apply_payout_cap(pnl: i128, cap: u64) -> i128 {
    let cap_i = cap as i128;
    if pnl > cap_i {
        cap_i
    } else {
        pnl
    }
}

pub fn mark_price(spot: u128, twap: u128) -> Result<u128> {
    let p = if twap > 0 { twap } else { spot };
    require!(p > 0 && p <= PRICE_SCALE.saturating_mul(1_000_000_000), VaultError::InvalidPrice);
    Ok(p)
}

pub fn price_is_fresh(updated_at: i64, now: i64, max_staleness: i64) -> bool {
    if updated_at <= 0 || now < updated_at {
        return false;
    }
    now.saturating_sub(updated_at) <= max_staleness
}

pub fn oi_cap_amount(lp_assets: u64, cap_bps: u16) -> Result<u64> {
    let n = (lp_assets as u128)
        .checked_mul(cap_bps as u128)
        .ok_or(VaultError::MathOverflow)?
        / BPS as u128;
    u64::try_from(n).map_err(|_| VaultError::MathOverflow.into())
}

pub fn shares_for_deposit(amount: u64, total_shares: u64, lp_assets: u64) -> Result<u64> {
    require!(amount > 0, VaultError::ZeroAmount);
    if total_shares == 0 || lp_assets == 0 {
        return Ok(amount);
    }
    let s = (amount as u128)
        .checked_mul(total_shares as u128)
        .ok_or(VaultError::MathOverflow)?
        / (lp_assets as u128);
    let out = u64::try_from(s).map_err(|_| VaultError::MathOverflow)?;
    require!(out > 0, VaultError::AmountTooSmall);
    Ok(out)
}

pub fn assets_for_shares(shares: u64, total_shares: u64, lp_assets: u64) -> Result<u64> {
    require!(shares > 0, VaultError::ZeroAmount);
    require!(total_shares > 0, VaultError::InsufficientBalance);
    let a = (shares as u128)
        .checked_mul(lp_assets as u128)
        .ok_or(VaultError::MathOverflow)?
        / (total_shares as u128);
    let out = u64::try_from(a).map_err(|_| VaultError::MathOverflow)?;
    require!(out > 0, VaultError::AmountTooSmall);
    Ok(out)
}

pub fn withdrawable_lp(lp_assets: u64, reserved: u64) -> u64 {
    lp_assets.saturating_sub(reserved)
}

/// Remaining trader equity after P&L, funding and the close fee. Never negative.
pub fn trader_credit(margin: u64, pnl: i128, close_fee: u64, funding: u64) -> u64 {
    let mut eq = margin as i128 + pnl;
    eq -= close_fee as i128;
    eq -= funding as i128;
    if eq <= 0 {
        0
    } else {
        eq as u64
    }
}

pub fn maintenance_level(margin: u64, maintenance_bps: u16) -> u64 {
    ((margin as u128) * (maintenance_bps as u128) / (BPS as u128)) as u64
}

pub fn is_liquidatable(
    margin: u64,
    pnl: i128,
    close_fee: u64,
    funding: u64,
    maintenance_bps: u16,
    mark: u128,
    stop_price: u128,
    take_profit: u128,
    opened_at: i64,
    now: i64,
    max_hold_secs: i64,
) -> bool {
    if stop_price > 0 && mark >= stop_price {
        return true;
    }
    if take_profit > 0 && mark <= take_profit {
        return true;
    }
    if max_hold_secs > 0 && now.saturating_sub(opened_at) >= max_hold_secs {
        return true;
    }
    let credit = trader_credit(margin, pnl, close_fee, funding);
    credit <= maintenance_level(margin, maintenance_bps)
}

pub fn usd_to_price(usd: f64) -> Option<u128> {
    if !(usd.is_finite() && usd > 0.0) {
        return None;
    }
    let scaled = usd * (PRICE_SCALE as f64);
    if scaled > u128::MAX as f64 {
        return None;
    }
    Some(scaled.round() as u128)
}

#[cfg(test)]
mod tests {
    use super::*;

    const USD: u64 = USDC_UNIT;

    #[test]
    fn ten_dollar_short_at_2x_is_twenty_notional() {
        let n = notional_from_margin(10 * USD, 20_000).unwrap();
        assert_eq!(n, 20 * USD);
    }

    #[test]
    fn default_fees_on_twenty_notional() {
        let n = 20 * USD;
        assert_eq!(fee_amount(n, 40).unwrap(), 80_000); // $0.08
        assert_eq!(payout_cap_amount(n, 10_000).unwrap(), 20 * USD);
    }

    #[test]
    fn winning_short_price_drop_pays_trader() {
        let entry = usd_to_price(1.0).unwrap();
        let exit = usd_to_price(0.75).unwrap();
        let pnl = short_pnl(20 * USD, entry, exit).unwrap();
        assert_eq!(pnl, 5 * USD as i128);
        let credit = trader_credit(10 * USD, pnl, 80_000, 0);
        assert_eq!(credit, 10 * USD + 5 * USD - 80_000);
    }

    #[test]
    fn losing_short_price_pump_eats_margin() {
        let entry = usd_to_price(1.0).unwrap();
        let exit = usd_to_price(1.60).unwrap();
        let pnl = short_pnl(20 * USD, entry, exit).unwrap();
        assert_eq!(pnl, -(12 * USD as i128));
        let credit = trader_credit(10 * USD, pnl, 80_000, 0);
        assert_eq!(credit, 0);
    }

    #[test]
    fn payout_is_capped_at_one_x_notional() {
        let entry = usd_to_price(1.0).unwrap();
        let exit = usd_to_price(0.01).unwrap();
        // A short cannot profit more than 1x notional (price cannot go below 0).
        // Prove the cap by applying a 0.5x ceiling to a 99% dump.
        let raw = short_pnl(20 * USD, entry, exit).unwrap();
        assert!(raw > 10 * USD as i128);
        let pnl = apply_payout_cap(raw, 10 * USD);
        assert_eq!(pnl, 10 * USD as i128);
    }

    #[test]
    fn funding_one_hour_on_twenty_notional() {
        // 0.010%/hr of $20 = $0.002
        let f = funding_owed(20 * USD, 1, 3_600).unwrap();
        assert_eq!(f, 2_000);
    }

    #[test]
    fn oi_caps_allow_twenty_notional_in_hundred_pool() {
        let lp = 100 * USD;
        assert_eq!(oi_cap_amount(lp, 2_000).unwrap(), 20 * USD);
        assert_eq!(oi_cap_amount(lp, 5_000).unwrap(), 50 * USD);
        assert!(20 * USD <= oi_cap_amount(lp, 2_000).unwrap());
        assert!(20 * USD + 1 > oi_cap_amount(lp, 2_000).unwrap());
    }

    #[test]
    fn withdrawal_cannot_touch_reserved_payout() {
        let lp = 100 * USD + 80_000; // $100 + open fee
        let reserved = 20 * USD;
        assert_eq!(withdrawable_lp(lp, reserved), lp - reserved);
        assert!(80 * USD + 80_000 <= withdrawable_lp(lp, reserved));
        assert!(80 * USD + 80_000 + 1 > withdrawable_lp(lp, reserved));
    }

    #[test]
    fn stale_and_future_prices_are_rejected() {
        assert!(price_is_fresh(1_000, 1_050, 90));
        assert!(!price_is_fresh(1_000, 1_091, 90));
        assert!(!price_is_fresh(1_100, 1_000, 90));
        assert!(!price_is_fresh(0, 1_000, 90));
    }

    #[test]
    fn wash_trade_same_user_net_unchanged() {
        // User starts with $200. Deposits $100, opens $10 @ 2x, closes at the same price, withdraws LP.
        let start = 200 * USD;
        let mut wallet = start;
        let deposit = 100 * USD;
        wallet -= deposit;
        let mut lp_assets = deposit;
        let mut total_shares = shares_for_deposit(deposit, 0, 0).unwrap();
        let user_shares = total_shares;

        let margin = 10 * USD;
        let notional = notional_from_margin(margin, 20_000).unwrap();
        let open_fee = fee_amount(notional, 40).unwrap();
        wallet -= margin + open_fee;
        lp_assets += open_fee;

        let close_fee = fee_amount(notional, 40).unwrap();
        let pnl = short_pnl(notional, usd_to_price(1.0).unwrap(), usd_to_price(1.0).unwrap()).unwrap();
        let credit = trader_credit(margin, pnl, close_fee, 0);
        wallet += credit;
        // Close fee is already withheld from `credit`, so LP gains margin - credit.
        lp_assets = lp_assets + margin - credit;

        let assets = assets_for_shares(user_shares, total_shares, lp_assets).unwrap();
        wallet += assets;
        lp_assets -= assets;
        total_shares -= user_shares;
        assert_eq!(wallet, start);
        assert_eq!(lp_assets, 0);
        assert_eq!(total_shares, 0);
        // Fees stayed inside the pool until the LP withdrew them back to the same user.
        assert_eq!(open_fee + close_fee, 160_000);
    }

    #[test]
    fn liquidation_triggers_on_stop_tp_hold_and_maintenance() {
        let mark = usd_to_price(1.2).unwrap();
        assert!(is_liquidatable(
            10 * USD, -4 * (USD as i128), 80_000, 0, 500,
            mark, usd_to_price(1.1).unwrap(), 0, 0, 10, 1_000
        ));
        assert!(is_liquidatable(
            10 * USD, 2 * (USD as i128), 80_000, 0, 500,
            usd_to_price(0.7).unwrap(), 0, usd_to_price(0.8).unwrap(), 0, 10, 1_000
        ));
        assert!(is_liquidatable(
            10 * USD, 0, 80_000, 0, 500,
            usd_to_price(1.0).unwrap(), 0, 0, 0, 2_000, 1_000
        ));
        // 50% pump on 2x wipes most of the $10 margin.
        let pnl = short_pnl(20 * USD, usd_to_price(1.0).unwrap(), usd_to_price(1.5).unwrap()).unwrap();
        assert!(is_liquidatable(
            10 * USD, pnl, 80_000, 0, 500,
            usd_to_price(1.5).unwrap(), 0, 0, 0, 10, 10_000
        ));
        assert!(!is_liquidatable(
            10 * USD, 0, 80_000, 0, 500,
            usd_to_price(1.0).unwrap(), 0, 0, 0, 10, 10_000
        ));
    }
}
