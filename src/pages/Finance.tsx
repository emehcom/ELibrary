import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Building2,
  Clock3,
  DollarSign,
  History,
  Plus,
  ReceiptText,
  WalletCards,
} from "lucide-react";
import { supabase } from "../lib/supabase";
import { formatMinorCurrency } from "../lib/money";
import { usePageRefresh } from "../components/PageRefreshContext";
import { useNotifications } from "../components/NotificationProvider";
import { logSafeError, safeErrorMessage } from "../lib/errors";

type BalanceRow = { currency: string; available_minor: number };
type SoldRow = {
  book_id: string;
  title: string;
  cover_url: string | null;
  currency: string;
  paid_order_count: number;
  gross_sales_minor: number;
  author_earnings_minor: number;
};
type PurchaseRow = {
  purchased_at: string | null;
  book_id: string;
  title: string;
  author: string;
  currency: string;
  amount_minor: number;
  entitlement_state: string;
};
type WithdrawalRow = {
  id: string;
  currency: string;
  amount_minor: number;
  state: string;
  requested_at: string;
  processed_at: string | null;
  masked_label: string;
  provider_reference: string | null;
  failure_code: string | null;
};
type DestinationRow = {
  id: string;
  currency: string;
  bank_country: string;
  masked_label: string;
  account_name: string;
  verification_state: string;
  is_default: boolean;
  created_at: string;
};
type WalletTransactionRow = {
  posted_at: string;
  currency: string;
  category: string;
  amount_delta_minor: number;
};

export default function Finance() {
  const { notify } = useNotifications();
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [sold, setSold] = useState<SoldRow[]>([]);
  const [purchases, setPurchases] = useState<PurchaseRow[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRow[]>([]);
  const [destinations, setDestinations] = useState<DestinationRow[]>([]);
  const [transactions, setTransactions] = useState<WalletTransactionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [depositCurrency, setDepositCurrency] = useState("USD");
  const [depositing, setDepositing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const [
      balanceResult,
      soldResult,
      purchaseResult,
      withdrawalResult,
      destinationResult,
      transactionResult,
    ] = await Promise.all([
      supabase.rpc("get_my_wallet_summary"),
      supabase.rpc("get_my_books_sold"),
      supabase.rpc("get_my_purchase_history"),
      supabase.rpc("get_my_withdrawal_history"),
      supabase.rpc("get_my_payout_destinations"),
      supabase.rpc("get_my_wallet_transactions"),
    ]);
    const failures = [
      balanceResult.error,
      soldResult.error,
      purchaseResult.error,
      withdrawalResult.error,
      destinationResult.error,
      transactionResult.error,
    ].filter(Boolean);
    if (failures.length) {
      failures.forEach((failure) => logSafeError("Could not load Finance:", failure));
      const message = safeErrorMessage(failures[0], "We couldn't load your Finance data.");
      setError(message);
      notify(message, "error");
    } else {
      setBalances((balanceResult.data ?? []) as BalanceRow[]);
      setSold((soldResult.data ?? []) as SoldRow[]);
      setPurchases((purchaseResult.data ?? []) as PurchaseRow[]);
      setWithdrawals((withdrawalResult.data ?? []) as WithdrawalRow[]);
      setDestinations((destinationResult.data ?? []) as DestinationRow[]);
      setTransactions((transactionResult.data ?? []) as WalletTransactionRow[]);
    }
    setLoading(false);
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);
  usePageRefresh(load);

  async function deposit() {
    const amount = Number(depositAmount);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      setError("Enter a valid whole-minor-unit deposit amount.");
      return;
    }
    setDepositing(true);
    setError("");
    try {
      const { data, error: depositError } = await supabase.functions.invoke(
        "prepare-wallet-deposit",
        {
          body: {
            amountMinor: amount,
            currency: depositCurrency,
            idempotencyKey: crypto.randomUUID(),
          },
        },
      );
      if (depositError) throw depositError;
      if (typeof data?.checkoutUrl === "string") {
        window.location.assign(data.checkoutUrl);
      } else if (data?.alreadyCaptured) {
        await load();
      }
    } catch (caught) {
      logSafeError("Could not prepare wallet deposit:", caught);
      const message = safeErrorMessage(caught, "Could not start wallet deposit.");
      setError(message);
      notify(message, "error");
    } finally {
      setDepositing(false);
    }
  }

  return (
    <div className="content-page">
      <div className="page-heading">
        <div>
          <span className="eyebrow">YOUR FINANCES</span>
          <h1>Finance<span className="title-period">.</span></h1>
          <p>Manage balances, sales, purchases, payouts, and wallet activity.</p>
        </div>
        <Link className="button button-primary" to="/finance/sell-a-book">
          <Plus size={17} /> Sell a Book
        </Link>
      </div>

      {error && <div className="alert error" role="alert">{error}</div>}
      {loading ? (
        <div className="loading-grid">{[1, 2, 3, 4].map((n) => <div className="skeleton-card" key={n} />)}</div>
      ) : (
        <>
          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">01</span><h2><WalletCards size={18} /> Account Balance</h2></div></div>
            <div className="stats-row">
              {balances.map((row) => (
                <div className="stat-card" key={row.currency}>
                  <span className="stat-label">{row.currency} AVAILABLE</span>
                  <strong>{formatMinorCurrency(row.available_minor, row.currency)}</strong>
                </div>
              ))}
              {balances.length === 0 && <div className="stat-card"><span className="stat-label">BALANCE</span><strong>0</strong></div>}
            </div>
            <div className="form-stack finance-deposit">
              <label>Deposit amount in minor units
                <input type="number" min="1" value={depositAmount} onChange={(event) => setDepositAmount(event.target.value)} />
              </label>
              <label>Currency
                <input value={depositCurrency} maxLength={3} onChange={(event) => setDepositCurrency(event.target.value.toUpperCase())} />
              </label>
              <button className="button button-secondary" type="button" disabled={depositing} onClick={() => void deposit()}>
                {depositing ? "Preparing…" : "Add funds"}
              </button>
            </div>
          </section>

          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">02</span><h2><DollarSign size={18} /> Books Sold</h2></div></div>
            {sold.length ? sold.map((row) => (
              <div className="admin-row" key={`${row.book_id}-${row.currency}`}>
                <strong>{row.title}</strong>
                <span>{row.paid_order_count} sales</span>
                <span>Gross {formatMinorCurrency(row.gross_sales_minor, row.currency)}</span>
                <span>Author earnings {formatMinorCurrency(row.author_earnings_minor, row.currency)}</span>
              </div>
            )) : <p>No paid books sold yet.</p>}
          </section>

          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">03</span><h2><History size={18} /> Purchase History</h2></div></div>
            {purchases.length ? purchases.map((row) => (
              <div className="admin-row" key={`${row.book_id}-${row.purchased_at}`}>
                <Link to={`/books/${row.book_id}`}><strong>{row.title}</strong></Link>
                <span>{row.author}</span>
                <span>{formatMinorCurrency(row.amount_minor, row.currency)}</span>
                <span>{row.entitlement_state}</span>
              </div>
            )) : <p>No purchases yet.</p>}
          </section>

          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">04</span><h2><Clock3 size={18} /> Withdrawal History</h2></div></div>
            {withdrawals.length ? withdrawals.map((row) => (
              <div className="admin-row" key={row.id}>
                <strong>{formatMinorCurrency(row.amount_minor, row.currency)}</strong>
                <span>{row.state}</span>
                <span>{row.masked_label}</span>
                {row.failure_code && <span>{row.failure_code}</span>}
              </div>
            )) : <p>No withdrawals yet.</p>}
          </section>

          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">05</span><h2><Building2 size={18} /> Bank Accounts</h2></div></div>
            {destinations.length ? destinations.map((row) => (
              <div className="admin-row" key={row.id}>
                <strong>{row.account_name}</strong>
                <span>{row.masked_label}</span>
                <span>{row.currency}</span>
                <span>{row.verification_state}</span>
              </div>
            )) : <p>No verified bank accounts.</p>}
          </section>

          <section className="finance-section">
            <div className="section-title-row"><div><span className="eyebrow">06</span><h2><ReceiptText size={18} /> Wallet Transactions</h2></div></div>
            {transactions.length ? transactions.map((row, index) => (
              <div className="admin-row" key={`${row.posted_at}-${row.category}-${index}`}>
                <strong>{row.category}</strong>
                <span>{formatMinorCurrency(Math.abs(row.amount_delta_minor), row.currency)}</span>
                <span>{row.amount_delta_minor >= 0 ? "Credit" : "Debit"}</span>
                <span>{new Date(row.posted_at).toLocaleString()}</span>
              </div>
            )) : <p>No wallet transactions yet.</p>}
          </section>
        </>
      )}
    </div>
  );
}
