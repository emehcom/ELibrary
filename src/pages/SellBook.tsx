import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { FileText, ShieldCheck, UploadCloud, X } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useAuth } from "../auth/AuthProvider";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

const categories = ["Fiction", "Education", "Business", "Technology", "Biography", "History", "Self-development", "Science", "Other"];
const MAX_FILE_SIZE = 50 * 1024 * 1024;

export default function SellBook() {
  const { user, displayName } = useAuth();
  const navigate = useNavigate();
  const { notify } = useNotifications();
  const fileRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [cover, setCover] = useState<File | null>(null);
  const [coverPreview, setCoverPreview] = useState("");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState(displayName ?? "");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("Education");
  const [pageCount, setPageCount] = useState(1);
  const [priceMinor, setPriceMinor] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!cover) {
      setCoverPreview("");
      return;
    }
    const preview = URL.createObjectURL(cover);
    setCoverPreview(preview);
    return () => URL.revokeObjectURL(preview);
  }, [cover]);

  function choosePdf(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    if (chosen.type !== "application/pdf" && !chosen.name.toLowerCase().endsWith(".pdf")) {
      setError("Choose a PDF file.");
      return;
    }
    if (chosen.size > MAX_FILE_SIZE) {
      setError("The selected PDF exceeds 50 MB.");
      return;
    }
    setError("");
    setFile(chosen);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!user || !file) return;
    const minorAmount = Number(priceMinor);
    if (!Number.isSafeInteger(minorAmount) || minorAmount <= 0) {
      setError("Selling price must be a positive integer in minor currency units.");
      return;
    }
    if (!/^[A-Z]{3}$/.test(currency) || !rightsConfirmed) {
      setError("Confirm rights and enter a valid three-letter currency code.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const stagingId = crypto.randomUUID();
      const filePath = `${user.id}/paid-staging/${stagingId}.pdf`;
      const { error: uploadError } = await supabase.storage
        .from("book-pdfs")
        .upload(filePath, file, { contentType: "application/pdf", upsert: false });
      if (uploadError) throw uploadError;

      let coverUrl: string | null = null;
      if (cover) {
        const coverPath = `${user.id}/paid-covers/${stagingId}.jpg`;
        const imageBitmap = await createImageBitmap(cover);
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 900 / imageBitmap.width, 1200 / imageBitmap.height);
        canvas.width = Math.max(1, Math.round(imageBitmap.width * scale));
        canvas.height = Math.max(1, Math.round(imageBitmap.height * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Could not prepare the cover image.");
        context.drawImage(imageBitmap, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not prepare cover.")), "image/jpeg", 0.82),
        );
        const { error: coverError } = await supabase.storage
          .from("book-covers")
          .upload(coverPath, blob, { contentType: "image/jpeg", upsert: false });
        if (coverError) throw coverError;
        coverUrl = supabase.storage.from("book-covers").getPublicUrl(coverPath).data.publicUrl;
      }

      const { error: submitError } = await supabase.functions.invoke(
        "submit-paid-book",
        {
          body: {
            title: title.trim(),
            author: author.trim(),
            description: description.trim() || null,
            category,
            pageCount,
            filePath,
            coverUrl,
            allowReading: true,
            allowDownload: true,
            priceMinor: minorAmount,
            currency,
            rightsConfirmed: true,
            rightsDeclarationVersion: "elibrary-paid-rights-v1",
          },
        },
      );
      if (submitError) {
        await supabase.storage.from("book-pdfs").remove([filePath]);
        throw submitError;
      }
      notify("Paid book submitted for review.", "success");
      navigate("/finance", { replace: true });
    } catch (caught) {
      logSafeError("Could not submit paid book:", caught);
      const message = safeErrorMessage(caught, "Could not submit paid book.");
      setError(message);
      notify(message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="content-page narrow-page">
      <Link className="back-link" to="/finance">← Back to Finance</Link>
      <div className="page-heading"><div><span className="eyebrow">PAID PUBLISHING</span><h1>Sell a Book<span className="title-period">.</span></h1><p>Paid books are private and require approval before purchase.</p></div></div>
      <form className="upload-form" onSubmit={submit}>
        <div className="form-section">
          <div className="section-heading"><span className="section-index">01</span><div><h2>Book PDF</h2><p>Private staging · 50 MB maximum</p></div></div>
          <input ref={fileRef} type="file" accept="application/pdf,.pdf" hidden onChange={choosePdf} />
          {file ? (
            <div className="selected-file"><span className="file-icon"><FileText size={21} /></span><div className="file-meta"><strong>{file.name}</strong><span>{(file.size / 1048576).toFixed(2)} MB</span></div><button type="button" className="icon-button" onClick={() => setFile(null)}><X size={17} /></button></div>
          ) : <button type="button" className="dropzone" onClick={() => fileRef.current?.click()}><UploadCloud size={23} /><strong>Choose a private PDF</strong></button>}
        </div>
        <div className="form-section">
          <div className="section-heading"><span className="section-index">02</span><div><h2>Book information</h2></div></div>
          <div className="form-stack">
            <label>Cover image<input ref={coverRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => setCover(event.target.files?.[0] ?? null)} /></label>
            {coverPreview && <img src={coverPreview} alt="Paid book cover preview" style={{ maxWidth: "180px" }} />}
            <label>Book title<input required maxLength={180} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
            <label>Author or creator<input required maxLength={160} value={author} onChange={(event) => setAuthor(event.target.value)} /></label>
            <label>Number of pages<input required type="number" min={1} max={100000} value={pageCount} onChange={(event) => setPageCount(Math.max(1, Number(event.target.value) || 1))} /></label>
            <label>Category<select value={category} onChange={(event) => setCategory(event.target.value)}>{categories.map((item) => <option key={item}>{item}</option>)}</select></label>
            <label>Description<textarea rows={4} maxLength={1500} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
          </div>
        </div>
        <div className="form-section">
          <div className="section-heading"><span className="section-index">03</span><div><h2>Price and rights</h2></div></div>
          <div className="form-stack">
            <label>Price in minor units<input required type="number" min={1} value={priceMinor} onChange={(event) => setPriceMinor(event.target.value)} /></label>
            <label>Currency<input required minLength={3} maxLength={3} value={currency} onChange={(event) => setCurrency(event.target.value.toUpperCase())} /></label>
            <label className="rights-check"><input type="checkbox" checked={rightsConfirmed} onChange={(event) => setRightsConfirmed(event.target.checked)} /><span><ShieldCheck size={16} /> I own or am authorized to sell this book and confirm the rights declaration.</span></label>
          </div>
        </div>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="upload-submit"><button className="button button-primary" disabled={busy || !file || !rightsConfirmed || !title.trim() || !author.trim()}>{busy ? "Submitting…" : "Submit for approval"}</button></div>
      </form>
    </div>
  );
}
