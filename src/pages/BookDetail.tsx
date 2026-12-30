import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, BookOpen, Download, FileText, Trash2, UserRound, Wallet } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import type { Book } from "../types";
import { formatMinorCurrency } from "../lib/money";
import { usePageRefresh } from "../components/PageRefreshContext";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

export default function BookDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { notify, notifyError } = useNotifications();
  const [book, setBook] = useState<Book | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [isOwner, setIsOwner] = useState(false);
  const [hasPaidAccess, setHasPaidAccess] = useState(false);
  const [walletBalance, setWalletBalance] = useState<number | null>(null);
  const [purchasing, setPurchasing] = useState(false);
  const [removing, setRemoving] = useState(false);

  const loadBook = useCallback(async () => {
    if (!id) return;
    setIsOwner(false);
    setHasPaidAccess(false);
    setWalletBalance(null);
    try {
      const { data, error: fetchError } = await supabase
        .from("books")
        .select("id,title,author,description,category,page_count,cover_url,file_size,allow_reading,allow_download,status,publishing_type,paid_review_state,price_minor,currency,created_at")
        .eq("id", id)
        .eq("status", "published")
        .maybeSingle();
      if (fetchError) {
        logSafeError("Could not load book details:", fetchError);
        const message = safeErrorMessage(fetchError, "We couldn't load this book right now. Please try again.");
        setError(message);
        notify(message, "error");
      } else {
        setError("");
        const foundBook = data as Book | null;
        setBook(foundBook);
        if (foundBook) {
          const [
            { data: myBooks, error: myBooksError },
            { data: purchases, error: purchasesError },
            { data: balances, error: balancesError },
          ] = await Promise.all([
            supabase.rpc("get_my_books"),
            supabase.rpc("get_my_purchase_history"),
            supabase.rpc("get_my_wallet_summary"),
          ]);
          if (myBooksError) logSafeError("Could not check book ownership:", myBooksError);
          if (purchasesError) logSafeError("Could not check purchase entitlement:", purchasesError);
          if (balancesError) logSafeError("Could not load wallet balance:", balancesError);
          setIsOwner(
            !myBooksError &&
              (myBooks ?? []).some((ownedBook: { id: string }) => ownedBook.id === foundBook.id),
          );
          setHasPaidAccess(
            foundBook.publishing_type === "free" ||
              (!purchasesError &&
                (purchases ?? []).some((purchase: { book_id: string; entitlement_state: string }) =>
                  purchase.book_id === foundBook.id &&
                  purchase.entitlement_state === "active",
                )),
          );
          const balanceRow = !balancesError
            ? (balances ?? []).find((row: { currency: string }) =>
                row.currency === foundBook.currency,
              )
            : null;
          setWalletBalance(balanceRow?.available_minor ?? null);
        }
      }
    } catch (fetchError) {
      logSafeError("Could not load book details:", fetchError);
      const message = safeErrorMessage(fetchError, "We couldn't load this book right now. Please try again.");
      setError(message);
      notifyError(fetchError, message);
    } finally {
      setBusy(false);
    }
  }, [id, notify, notifyError]);

  useEffect(() => {
    void loadBook();
  }, [loadBook]);

  usePageRefresh(loadBook);

  async function downloadBook() {
    if (!book) return;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (sessionError || !accessToken) throw sessionError ?? new Error("Sign in again to download this book.");
      const gatewayUrl = new URL(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/get-book-url`,
      );
      gatewayUrl.searchParams.set("bookId", book.id);
      gatewayUrl.searchParams.set("action", "download");
      const response = await fetch(gatewayUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw new Error(
          typeof failure?.error === "string"
            ? failure.error
            : "We couldn't prepare the download. Please try again.",
        );
      }
      const blob = await response.blob();
      const fileUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = fileUrl;
      anchor.download = `${book.title.replace(/[\\/:*?"<>|]/g, "_")}.pdf`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(fileUrl), 1000);
    } catch (error) {
      logSafeError("Could not prepare book download:", error);
      const message = safeErrorMessage(error, "We couldn't prepare the download. Please try again.");
      setActionError(message);
      notifyError(error, message);
    }
  }

  async function buyWithCard() {
    if (!book || purchasing) return;
    setPurchasing(true);
    setActionError("");
    try {
      const { data, error: checkoutError } = await supabase.functions.invoke(
        "prepare-book-checkout",
        { body: { bookId: book.id, idempotencyKey: crypto.randomUUID() } },
      );
      if (checkoutError) throw checkoutError;
      if (data?.alreadyPaid) {
        setHasPaidAccess(true);
        return;
      }
      if (typeof data?.checkoutUrl !== "string") {
        throw new Error("Checkout could not be prepared.");
      }
      window.location.assign(data.checkoutUrl);
    } catch (error) {
      logSafeError("Could not prepare book checkout:", error);
      const message = safeErrorMessage(error, "We couldn't start checkout. Please try again.");
      setActionError(message);
      notifyError(error, message);
    } finally {
      setPurchasing(false);
    }
  }

  async function buyWithWallet() {
    if (!book || purchasing) return;
    setPurchasing(true);
    setActionError("");
    try {
      const { data, error: purchaseError } = await supabase.functions.invoke(
        "buy-book-with-wallet",
        { body: { bookId: book.id, idempotencyKey: crypto.randomUUID() } },
      );
      if (purchaseError) throw purchaseError;
      if (typeof data?.orderId !== "string") {
        throw new Error("Wallet purchase could not be confirmed.");
      }
      setHasPaidAccess(true);
      notify("Book purchased with your wallet.", "success");
    } catch (error) {
      logSafeError("Could not purchase book with wallet:", error);
      const message = safeErrorMessage(error, "We couldn't complete the wallet purchase.");
      setActionError(message);
      notifyError(error, message);
    } finally {
      setPurchasing(false);
    }
  }

  async function removeListing() {
    if (!book || !isOwner || removing) return;
    const confirmed = window.confirm(
      `Remove "${book.title}" from the marketplace? Existing paid purchasers keep their access.`,
    );
    if (!confirmed) return;

    setRemoving(true);
    setActionError("");
    try {
      const { error: unpublishError } = await supabase.functions.invoke(
        "unpublish-book",
        { body: { bookId: book.id } },
      );
      if (unpublishError) throw unpublishError;
      navigate("/dashboard", { replace: true });
    } catch (removeError) {
      logSafeError("Could not remove book listing:", removeError);
      const message = safeErrorMessage(removeError, "We couldn't remove this listing. Please try again.");
      setActionError(message);
      notifyError(removeError, message);
    } finally {
      setRemoving(false);
    }
  }

  if (busy) return <div className="screen-center"><div className="spinner" /><p>Opening book details…</p></div>;
  if (error || !book) return <div className="content-page"><Link to="/books" className="back-link"><ArrowLeft size={16} /> Back to explore</Link><div className="empty-state"><h3>We couldn't find that book</h3><p>{error || "It may have been removed or is no longer available."}</p></div></div>;

  return (
    <div className="content-page">
      <Link to="/books" className="back-link"><ArrowLeft size={16} /> Back to explore</Link>
      <div className="detail-layout">
        <div className={`detail-cover ${book.cover_url ? "has-image" : ""}`}>{book.cover_url ? <img src={book.cover_url} alt={`${book.title} cover`} /> : <div className="cover-placeholder"><span className="cover-kicker">{book.category || "ELIBRARY EDITION"}</span><BookOpen size={45} strokeWidth={1.1} /><span className="cover-title">{book.title}</span><span className="cover-author">{book.author}</span></div>}</div>
        <div className="detail-copy"><span className="eyebrow">{book.category || "GENERAL READING"}</span><h1>{book.title}<span className="title-period">.</span></h1><div className="detail-author"><UserRound size={16} /> {book.author}</div><p className="detail-description">{book.description || "A book shared with the Elibrary community."}</p>
          <div className="detail-meta"><span><FileText size={16} /> PDF document</span><span>{book.page_count || "—"} pages</span><span>{(book.file_size / (1024 * 1024)).toFixed(1)} MB</span></div>
          {book.publishing_type === "paid" && (
            <div className="marketplace-price">
              {book.price_minor !== null && book.currency
                ? formatMinorCurrency(book.price_minor, book.currency)
                : "Price unavailable"}
            </div>
          )}
          {book.publishing_type === "free" || hasPaidAccess ? (
            <div className="detail-actions">
              {book.allow_reading && <Link className="button button-primary" to={`/read/${book.id}`}><BookOpen size={17} /> Read online</Link>}
              {book.allow_download && <button className="button button-secondary" onClick={downloadBook}><Download size={17} /> Download PDF</button>}
            </div>
          ) : (
            <div className="detail-actions purchase-actions">
              <button className="button button-primary" onClick={() => void buyWithCard()} disabled={purchasing || isOwner}>
                {purchasing ? "Preparing checkout…" : "Buy this book"}
              </button>
              <button className="button button-secondary" onClick={() => void buyWithWallet()} disabled={purchasing || isOwner || walletBalance === null || book.price_minor === null || walletBalance < book.price_minor}>
                <Wallet size={17} /> {purchasing ? "Processing…" : "Pay with wallet"}
              </button>
              {walletBalance === null && <small>Wallet balance is unavailable.</small>}
              {walletBalance !== null && book.price_minor !== null && walletBalance < book.price_minor && (
                <small>Not enough wallet balance. <Link to="/finance">Add funds in Finance.</Link></small>
              )}
              {isOwner && <small>You cannot purchase your own book.</small>}
            </div>
          )}
          <p className="detail-footnote">{book.publishing_type === "paid" ? "Purchases are linked to your account and remain available in your library." : "Available to signed-in readers. Please respect the author's rights."}</p>
          {actionError && <div className="alert error" role="alert">{actionError}</div>}
          {isOwner && (
            <div className="owner-management">
              <div className="owner-note">You uploaded this book.</div>
              <button
                type="button"
                className="button button-danger"
                onClick={() => void removeListing()}
                disabled={removing}
              >
                <Trash2 size={16} />
                {removing ? "Removing…" : "Remove listing"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}