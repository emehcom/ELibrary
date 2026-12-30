import { useEffect, useRef, useState, type FormEvent, type ChangeEvent } from "react";
import { FileUp, FileText, X, ShieldCheck } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { pdfjs } from "react-pdf";
import { supabase } from "../lib/supabase";
import { useAuth } from "../auth/AuthProvider";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_THUMBNAIL_SIZE = 5 * 1024 * 1024;
const MAX_THUMBNAIL_WIDTH = 900;
const MAX_THUMBNAIL_HEIGHT = 1200;
const categories = ["Fiction", "Education", "Business", "Technology", "Biography", "History", "Self-development", "Science", "Other"];

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not create a book thumbnail."));
      },
      "image/jpeg",
      0.82,
    );
  });
}

function getThumbnailDimensions(width: number, height: number) {
  const scale = Math.min(
    1,
    MAX_THUMBNAIL_WIDTH / width,
    MAX_THUMBNAIL_HEIGHT / height,
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function createThumbnailFromImage(file: File): Promise<Blob> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Could not read the selected thumbnail image."));
      image.src = objectUrl;
    });

    const dimensions = getThumbnailDimensions(
      image.naturalWidth,
      image.naturalHeight,
    );
    const canvas = document.createElement("canvas");
    canvas.width = dimensions.width;
    canvas.height = dimensions.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the thumbnail image.");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, dimensions.width, dimensions.height);
    return await canvasToJpeg(canvas);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function createThumbnailFromPdf(file: File): Promise<Blob> {
  const document = await pdfjs.getDocument({
    data: await file.arrayBuffer(),
  }).promise;
  const canvas = window.document.createElement("canvas");
  try {
    const page = await document.getPage(1);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(
      1,
      MAX_THUMBNAIL_WIDTH / baseViewport.width,
      MAX_THUMBNAIL_HEIGHT / baseViewport.height,
    );
    const viewport = page.getViewport({ scale });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the PDF thumbnail.");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport }).promise;
    return await canvasToJpeg(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    await document.destroy();
  }
}

export default function Upload() {
  const { user, displayName } = useAuth();
  const navigate = useNavigate();
  const { notify, notifyError } = useNotifications();
  const inputRef = useRef<HTMLInputElement>(null);
  const thumbnailInputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [thumbnailFile, setThumbnailFile] = useState<File | null>(null);
  const [thumbnailPreviewUrl, setThumbnailPreviewUrl] = useState("");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("Education");
  const [pageCount, setPageCount] = useState(1);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setAuthor(displayName ?? "");
  }, [displayName]);

  useEffect(() => {
    if (!thumbnailFile) {
      setThumbnailPreviewUrl("");
      return;
    }

    const previewUrl = URL.createObjectURL(thumbnailFile);
    setThumbnailPreviewUrl(previewUrl);
    return () => URL.revokeObjectURL(previewUrl);
  }, [thumbnailFile]);

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    if (chosen.type !== "application/pdf" && !chosen.name.toLowerCase().endsWith(".pdf")) { setError("Choose a PDF file."); return; }
    if (chosen.size > MAX_FILE_SIZE) { setError("The selected file exceeds the 50 MB upload limit."); return; }
    setError(""); setFile(chosen);
    if (!title) setTitle(chosen.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " "));
  }

  function chooseThumbnail(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(chosen.type)) {
      setError("Choose a JPG, PNG, or WebP thumbnail image.");
      event.target.value = "";
      return;
    }
    if (chosen.size > MAX_THUMBNAIL_SIZE) {
      setError("Thumbnail images must be 5 MB or smaller.");
      event.target.value = "";
      return;
    }
    setError("");
    setThumbnailFile(chosen);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!user) { setError("Sign in before uploading a book."); return; }
    if (!file) { setError("Choose a PDF to upload."); return; }
    if (!rightsConfirmed) { setError("Confirm that you have the right to distribute this book."); return; }
    setBusy(true);
    try {
      const coverBlob = thumbnailFile
        ? await createThumbnailFromImage(thumbnailFile)
        : await createThumbnailFromPdf(file);
      const id = crypto.randomUUID();
      const filePath = `${user.id}/${id}.pdf`;
      const coverPath = `${user.id}/${id}.jpg`;

      const { error: uploadError } = await supabase.storage
        .from("book-pdfs")
        .upload(filePath, file, {
          contentType: "application/pdf",
          upsert: false,
        });
      if (uploadError) {
          logSafeError("PDF upload failed:", uploadError);
          const message = safeErrorMessage(uploadError, "Your upload could not be completed. Please try again.");
          setError(message);
          notify(message, "error");
        return;
      }

      const { error: coverUploadError } = await supabase.storage
        .from("book-covers")
        .upload(coverPath, coverBlob, {
          contentType: "image/jpeg",
          upsert: false,
          cacheControl: "3600",
        });
      if (coverUploadError) {
        const { error: cleanupError } = await supabase.storage
          .from("book-pdfs")
          .remove([filePath]);
        if (cleanupError) logSafeError("Could not clean up incomplete PDF upload:", cleanupError);
        const message = safeErrorMessage(
          coverUploadError,
          cleanupError
            ? "Your thumbnail could not be uploaded. Please try again. The incomplete PDF may need to be removed."
            : "Your thumbnail could not be uploaded. Please try again.",
        );
        setError(message);
        notify(message, "error");
        return;
      }

      const { data: coverData } = supabase.storage
        .from("book-covers")
        .getPublicUrl(coverPath);
      const { data, error: insertError } = await supabase.functions.invoke(
        "submit-free-book",
        {
          body: {
            title: title.trim(),
            author: author.trim(),
            description: description.trim() || null,
            category,
            pageCount,
            filePath,
            coverUrl: coverData.publicUrl,
            allowReading: true,
            allowDownload: true,
          },
        },
      );

      if (insertError || typeof data?.bookId !== "string") {
        const [pdfCleanup, coverCleanup] = await Promise.all([
          supabase.storage.from("book-pdfs").remove([filePath]),
          supabase.storage.from("book-covers").remove([coverPath]),
        ]);
        if (pdfCleanup.error) logSafeError("Could not clean up incomplete PDF upload:", pdfCleanup.error);
        if (coverCleanup.error) logSafeError("Could not clean up incomplete thumbnail upload:", coverCleanup.error);
        const cleanupFailed = Boolean(pdfCleanup.error || coverCleanup.error);
        const message = safeErrorMessage(
          insertError ?? new Error("Book submission did not return an ID."),
          cleanupFailed
            ? "Your book could not be published. Please try again. Some uploaded files may need to be removed."
            : "Your book could not be published. Please try again.",
        );
        setError(message);
        notify(message, "error");
        return;
      }

      navigate(`/books/${data.bookId}`);
    } catch (uploadError) {
      logSafeError("Could not complete book upload:", uploadError);
      const message = safeErrorMessage(uploadError, "Your upload could not be completed. Please try again.");
      setError(message);
      notifyError(uploadError, message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="content-page narrow-page">
      <div className="page-heading"><div><span className="eyebrow">GROW THE COLLECTION</span><h1>Share a book<span className="title-period">.</span></h1><p>Every good book deserves another reader.</p></div></div>
      <form className="upload-form" onSubmit={submit}>
        <div className="form-section"><div className="section-heading"><span className="section-index">01</span><div><h2>Your PDF</h2><p>PDF files only · 50 MB maximum</p></div></div>
          <input ref={inputRef} type="file" accept="application/pdf,.pdf" onChange={chooseFile} hidden />
          {file ? <div className="selected-file"><span className="file-icon"><FileText size={21} /></span><div className="file-meta"><strong>{file.name}</strong><span>{(file.size / (1024 * 1024)).toFixed(2)} MB · PDF document</span></div><button type="button" className="icon-button" onClick={() => { setFile(null); if (inputRef.current) inputRef.current.value = ""; }} aria-label="Remove selected file"><X size={17} /></button></div> : <button type="button" className="dropzone" onClick={() => inputRef.current?.click()}><span className="upload-icon"><FileUp size={23} /></span><strong>Choose a PDF file</strong><span>Browse your device to select a book</span><small>PDF · Up to 50 MB</small></button>}
        </div>
        <div className="form-section"><div className="section-heading"><span className="section-index">02</span><div><h2>Book thumbnail</h2><p>Add a custom cover image, or use the first PDF page automatically.</p></div></div>
          <input ref={thumbnailInputRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={chooseThumbnail} hidden />
          {thumbnailFile && thumbnailPreviewUrl ? <div className="thumbnail-preview"><img src={thumbnailPreviewUrl} alt="Selected book thumbnail preview" /><div className="file-meta"><strong>{thumbnailFile.name}</strong><span>Custom thumbnail · JPG, PNG, or WebP</span></div><button type="button" className="icon-button" onClick={() => { setThumbnailFile(null); if (thumbnailInputRef.current) thumbnailInputRef.current.value = ""; }} aria-label="Remove custom thumbnail"><X size={17} /></button></div> : <div className="thumbnail-choice"><button type="button" className="button button-secondary" onClick={() => thumbnailInputRef.current?.click()}><FileUp size={16} /> Choose thumbnail</button><p>No custom image? The first page of your PDF will be used.</p></div>}
        </div>
        <div className="form-section"><div className="section-heading"><span className="section-index">03</span><div><h2>Book details</h2><p>Help readers know what they are opening.</p></div></div>
          <div className="form-stack">
            <label>Book title<input required maxLength={180} value={title} onChange={e => setTitle(e.target.value)} placeholder="Enter the book title" /></label>
            <label>Author or creator<input required maxLength={160} value={author} onChange={e => setAuthor(e.target.value)} placeholder="Who wrote this book?" /></label>
            <label>Number of pages<input required type="number" min={1} max={100000} value={pageCount} onChange={e => setPageCount(Math.max(1, Number(e.target.value) || 1))} /></label>
            <label>Category<select value={category} onChange={e => setCategory(e.target.value)}>{categories.map(c => <option key={c}>{c}</option>)}</select></label>
            <label>Description <span className="optional-label">OPTIONAL</span><textarea rows={4} maxLength={1500} value={description} onChange={e => setDescription(e.target.value)} placeholder="What is this book about?" /></label>
          </div>
        </div>
        <div className="form-section"><div className="section-heading"><span className="section-index">04</span><div><h2>Sharing declaration</h2><p>Published books are available to signed-in Elibrary users for reading and downloading.</p></div></div><label className="rights-check"><input type="checkbox" checked={rightsConfirmed} onChange={e => setRightsConfirmed(e.target.checked)} /><span>I own this content or have permission to distribute it, and I agree to Elibrary's content rules.</span></label></div>
        {error && <div className="alert error">{error}</div>}
        <div className="upload-submit"><span><ShieldCheck size={16} /> Your upload is tied to your account.</span><button className="button button-primary" disabled={busy || !file || !rightsConfirmed || !title.trim() || !author.trim() || pageCount < 1}>{busy ? "Uploading…" : "Publish book"} <span>↗</span></button></div>
      </form>
    </div>
  );
}