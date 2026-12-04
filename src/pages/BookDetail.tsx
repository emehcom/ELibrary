import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, BookOpen, Download, FileText, Trash2, UserRound } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useAuth } from "../auth/AuthProvider";
import type { Book } from "../types";
import { usePageRefresh } from "../components/PageRefreshContext";

export default function BookDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [book, setBook] = useState<Book | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [deleting, setDeleting] = useState(false);

  const loadBook = useCallback(async () => {
    if (!id) return;
    const { data, error: fetchError } = await supabase
      .from("books")
      .select("*")
      .eq("id", id)
      .eq("status", "published")
      .maybeSingle();
    if (fetchError) setError(fetchError.message);
    else setError("");
    setBook(data as Book | null);
    setBusy(false);
  }, [id]);

  useEffect(() => {
    void loadBook();
  }, [loadBook]);

  usePageRefresh(loadBook);

  async function downloadBook() {
    if (!book) return;
    const { data, error: signedError } = await supabase.functions.invoke("get-book-url", { body: { bookId: book.id, action: "download" } });
    if (signedError || !data?.signedUrl) { setActionError(signedError?.message || data?.error || "Could not prepare the download."); return; }
    window.location.assign(data.signedUrl);
  }

  async function deleteBook() {
    if (!book || book.uploader_id !== user?.id || deleting) return;
    const confirmed = window.confirm(
      `Delete "${book.title}" from Elibrary? This cannot be undone.`,
    );
    if (!confirmed) return;

    setDeleting(true);
    setActionError("");
    try {
      const { error: pdfError } = await supabase.storage
        .from("book-pdfs")
        .remove([book.file_path]);
      if (pdfError) {
        setActionError(`Could not delete the PDF: ${pdfError.message}`);
        return;
      }

      const coverPath = `${book.uploader_id}/${book.id}.jpg`;
      const coverUrl = supabase.storage
        .from("book-covers")
        .getPublicUrl(coverPath).data.publicUrl;
      if (book.cover_url === coverUrl) {
        const { error: coverError } = await supabase.storage
          .from("book-covers")
          .remove([coverPath]);
        if (coverError) {
          setActionError(
            `The PDF was removed, but its thumbnail could not be deleted: ${coverError.message}. Please retry.`,
          );
          return;
        }
      }

      const { data, error: deleteError } = await supabase
        .from("books")
        .delete()
        .eq("id", book.id)
        .eq("uploader_id", user.id)
        .select("id")
        .maybeSingle();
      if (deleteError) {
        setActionError(
          `The book files were removed, but its record could not be deleted: ${deleteError.message}. Please retry.`,
        );
        return;
      }
      if (!data) {
        setActionError(
          "The book files were removed, but the book record could not be found or you no longer have permission to delete it.",
        );
        return;
      }

      navigate("/dashboard", { replace: true });
    } catch (deleteError) {
      setActionError(
        deleteError instanceof Error
          ? `Could not delete the book: ${deleteError.message}`
          : "Could not delete the book. Please try again.",
      );
    } finally {
      setDeleting(false);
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
          <div className="detail-actions">{book.allow_reading && <Link className="button button-primary" to={`/read/${book.id}`}><BookOpen size={17} /> Read online</Link>}{book.allow_download && <button className="button button-secondary" onClick={downloadBook}><Download size={17} /> Download PDF</button>}</div>
          <p className="detail-footnote">Available to signed-in readers. Please respect the author's rights.</p>
          {actionError && <div className="alert error" role="alert">{actionError}</div>}
          {book.uploader_id === user?.id && (
            <div className="owner-management">
              <div className="owner-note">You uploaded this book.</div>
              <button
                type="button"
                className="button button-danger"
                onClick={() => void deleteBook()}
                disabled={deleting}
              >
                <Trash2 size={16} />
                {deleting ? "Deleting…" : "Delete book"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}