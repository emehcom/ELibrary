
import { useCallback, useEffect, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  ArrowLeft,
  Volume2,
  Pause,
  Play,
  RotateCcw,
  X,
} from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import type { Book } from "../types";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import { useNotifications } from "../components/NotificationProvider";
import { safeErrorMessage, logSafeError } from "../lib/errors";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

type SpeechChunk = {
  page: number;
  text: string;
};

type SpeechStatus = "idle" | "speaking" | "paused";

type ActiveReadingContext = {
  bookId: string;
  bookTitle: string;
  bookAuthor: string;
  currentPage: number;
  pageText: string;
};

const MAX_SPEECH_CHUNK_LENGTH = 1400;

function splitTextIntoChunks(
  text: string,
  maxLength = MAX_SPEECH_CHUNK_LENGTH,
) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf(". ", maxLength);

    if (splitAt < maxLength * 0.5) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }

    if (splitAt < 1) splitAt = maxLength;

    const end =
      remaining[splitAt] === "."
        ? splitAt + 1
        : splitAt;

    chunks.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(
      remaining[splitAt] === "." ? end + 1 : end,
    ).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

function publishReadingContext(context: ActiveReadingContext | null) {
  window.dispatchEvent(
    new CustomEvent("elibrary:reading-context", { detail: context }),
  );
}

function getTouchDistance(touches: React.TouchList) {
  if (touches.length < 2) return 0;

  const first = touches[0];
  const second = touches[1];

  return Math.hypot(
    second.clientX - first.clientX,
    second.clientY - first.clientY,
  );
}

export default function Reader() {
  const { id } = useParams();
  const { notify } = useNotifications();

  const [book, setBook] = useState<Book | null>(null);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [scale, setScale] = useState(1);
  const [pageNumber, setPageNumber] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [stageWidth, setStageWidth] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pdfLoading, setPdfLoading] = useState(true);

  const [speechStatus, setSpeechStatus] = useState<SpeechStatus>("idle");
  const [speechPreparing, setSpeechPreparing] = useState(false);
  const [speechError, setSpeechError] = useState("");

  const stageRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const speechQueueRef = useRef<SpeechChunk[]>([]);
  const speechIndexRef = useRef(0);
  const speechSessionRef = useRef(0);
  const pinchDistanceRef = useRef<number | null>(null);
  const pinchScaleRef = useRef(1);

  const scrollToPage = useCallback((page: number) => {
    const stage = stageRef.current;
    if (!stage) return;

    const target = stage.querySelector<HTMLElement>(
      `[data-page-number="${page}"]`,
    );

    target?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, []);

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;

    const observer = new ResizeObserver(([entry]) => {
      setStageWidth(entry.contentRect.width);
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [loading, url]);

  // Detect the page currently visible while scrolling.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !numPages) return;

    const pages = stage.querySelectorAll<HTMLElement>(".pdf-page-shell");

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort(
            (a, b) =>
              b.intersectionRatio - a.intersectionRatio,
          );

        if (visible[0]) {
          const page = Number(
            (visible[0].target as HTMLElement).dataset.pageNumber,
          );

          if (page) setPageNumber(page);
        }
      },
      {
        root: stage,
        threshold: [0.15, 0.35, 0.55, 0.75],
      },
    );

    pages.forEach((page) => observer.observe(page));

    return () => observer.disconnect();
  }, [numPages, url, stageWidth, scale, pdfLoading]);

  const stopSpeaking = useCallback(() => {
    speechSessionRef.current += 1;
    window.speechSynthesis?.cancel();
    speechQueueRef.current = [];
    speechIndexRef.current = 0;
    setSpeechStatus("idle");
    setSpeechPreparing(false);
  }, []);

  useEffect(() => {
    let active = true;

    async function load() {
      stopSpeaking();
      pdfRef.current = null;
      publishReadingContext(null);
      setLoading(true);
      setError("");
      setSpeechError("");
      setUrl("");
      setBook(null);
      setPdfLoading(true);
      setNumPages(0);
      setPageNumber(1);

      if (!id) {
        setError("Book not found.");
        setLoading(false);
        return;
      }

      const { data: found, error: findError } = await supabase
        .from("books")
        .select("*")
        .eq("id", id)
        .eq("status", "published")
        .maybeSingle();

      if (!active) return;

      if (findError || !found) {
        if (findError) {
          logSafeError("Could not load book for reading:", findError);
          const message = safeErrorMessage(findError, "We couldn't load this book right now. Please try again.");
          setError(message);
          notify(message, "error");
        } else {
          setError("This book is not available.");
        }
        setLoading(false);
        return;
      }

      const item = found as Book;
      setBook(item);

      if (!item.allow_reading) {
        setError("The uploader has not enabled online reading for this book.");
        setLoading(false);
        return;
      }

      const { data, error: signedError } = await supabase.functions.invoke(
        "get-book-url",
        { body: { bookId: item.id, action: "read" } },
      );

      if (!active) return;

      if (signedError || !data?.signedUrl) {
        logSafeError("Could not prepare PDF for reading:", signedError ?? data?.error);
        const message = safeErrorMessage(signedError ?? data?.error, "We couldn't open this book right now. Please try again.");
        setError(message);
        notify(message, "error");
      } else {
        setUrl(data.signedUrl);
        setPdfLoading(true);
      }

      setLoading(false);
    }

    void load().catch((cause: unknown) => {
      if (!active) return;
      logSafeError("Could not load book for reading:", cause);
      const message = safeErrorMessage(
        cause,
        "We couldn't open this book right now. Please try again.",
      );
      setError(message);
      notify(message, "error");
      setLoading(false);
    });

    return () => {
      active = false;
      stopSpeaking();
      publishReadingContext(null);
    };
  }, [id, stopSpeaking, notify]);

  // Keep Favour updated with the page currently being read.
  useEffect(() => {
    let cancelled = false;

    async function updateReadingContext() {
      const pdf = pdfRef.current;

      if (!book || !url || pdfLoading || !pdf) {
        publishReadingContext(null);
        return;
      }

      try {
        const page = await pdf.getPage(pageNumber);
        const textContent = await page.getTextContent();
        const pageText = textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        if (cancelled) return;

        publishReadingContext({
          bookId: book.id,
          bookTitle: book.title,
          bookAuthor: book.author ?? "Unknown author",
          currentPage: pageNumber,
          pageText: pageText.slice(0, 12000),
        });
      } catch (cause) {
        if (!cancelled) {
          logSafeError("Could not extract the current reading page:", cause);
        }
      }
    }

    void updateReadingContext();

    return () => {
      cancelled = true;
    };
  }, [book, url, pdfLoading, pageNumber]);

  const speakChunk = useCallback(
    (index: number, session: number) => {
      const chunk = speechQueueRef.current[index];

      if (!chunk || session !== speechSessionRef.current) {
        if (session === speechSessionRef.current) {
          setSpeechStatus("idle");
          speechQueueRef.current = [];
          speechIndexRef.current = 0;
        }
        return;
      }

      speechIndexRef.current = index;
      setPageNumber(chunk.page);
      scrollToPage(chunk.page);

      const utterance = new SpeechSynthesisUtterance(chunk.text);
      utterance.rate = 1;
      utterance.pitch = 1;

      utterance.onend = () => {
        if (session !== speechSessionRef.current) return;
        speakChunk(index + 1, session);
      };

      utterance.onerror = (event) => {
        if (session !== speechSessionRef.current) return;

        if (event.error !== "canceled" && event.error !== "interrupted") {
          setSpeechError("Audio reading stopped unexpectedly. Try again.");
          setSpeechStatus("idle");
        }
      };

      window.speechSynthesis.speak(utterance);
    },
    [scrollToPage],
  );

  const startSpeaking = useCallback(async () => {
    if (!pdfRef.current || speechPreparing) return;

    if (!("speechSynthesis" in window)) {
      setSpeechError("Your browser does not support audio reading.");
      return;
    }

    const session = ++speechSessionRef.current;

    setSpeechError("");
    setSpeechPreparing(true);

    try {
      const pdf = pdfRef.current;
      const queue: SpeechChunk[] = [];

      for (let pageIndex = 1; pageIndex <= pdf.numPages; pageIndex += 1) {
        if (session !== speechSessionRef.current) return;

        const page = await pdf.getPage(pageIndex);
        const textContent = await page.getTextContent();
        const pageText = textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        for (const text of splitTextIntoChunks(pageText)) {
          queue.push({ page: pageIndex, text });
        }
      }

      if (session !== speechSessionRef.current) return;

      if (queue.length === 0) {
        setSpeechError(
          "No selectable text was found. Scanned PDFs need OCR before they can be read aloud.",
        );
        setSpeechPreparing(false);
        return;
      }

      speechQueueRef.current = queue;
      speechIndexRef.current = 0;
      window.speechSynthesis.cancel();

      setSpeechPreparing(false);
      setSpeechStatus("speaking");
      speakChunk(0, session);
    } catch (cause) {
      if (session !== speechSessionRef.current) return;

      logSafeError("Could not extract PDF text:", cause);
      setSpeechError("Could not prepare this PDF for audio reading.");
      notify("Could not prepare this PDF for audio reading. Please try again.", "error");
      setSpeechPreparing(false);
      setSpeechStatus("idle");
    }
  }, [speechPreparing, speakChunk, notify]);

  const pauseOrResume = useCallback(() => {
    if (!("speechSynthesis" in window)) return;

    if (speechStatus === "speaking") {
      window.speechSynthesis.pause();
      setSpeechStatus("paused");
    } else if (speechStatus === "paused") {
      window.speechSynthesis.resume();
      setSpeechStatus("speaking");
    }
  }, [speechStatus]);

  const restartSpeaking = useCallback(() => {
    if (!speechQueueRef.current.length) return;

    window.speechSynthesis.cancel();
    const session = ++speechSessionRef.current;
    speechIndexRef.current = 0;
    setSpeechError("");
    setSpeechStatus("speaking");
    speakChunk(0, session);
  }, [speakChunk]);

  const onDocumentLoadSuccess = useCallback((pdf: PDFDocumentProxy) => {
    pdfRef.current = pdf;
    setNumPages(pdf.numPages);
    setPageNumber(1);
    setPdfLoading(false);
    setError("");
  }, []);

  const onDocumentLoadError = useCallback((cause: Error) => {
    logSafeError("PDF rendering failed:", cause);
    pdfRef.current = null;
    setPdfLoading(false);
    setError("The PDF could not be displayed. Check your connection and try again.");
    notify("The PDF could not be displayed. Check your connection and try again.", "error");
    publishReadingContext(null);
  }, [notify]);

  // Pinch-to-zoom using two fingers.
  function handleTouchStart(event: React.TouchEvent<HTMLDivElement>) {
    if (event.touches.length === 2) {
      pinchDistanceRef.current = getTouchDistance(event.touches);
      pinchScaleRef.current = scale;
    }
  }

  function handleTouchMove(event: React.TouchEvent<HTMLDivElement>) {
    if (event.touches.length !== 2 || pinchDistanceRef.current === null) {
      return;
    }

    event.preventDefault();

    const currentDistance = getTouchDistance(event.touches);
    const ratio = currentDistance / pinchDistanceRef.current;

    setScale(
      Math.min(2.5, Math.max(0.65, pinchScaleRef.current * ratio)),
    );
  }

  function handleTouchEnd() {
    pinchDistanceRef.current = null;
  }

  const pageWidth = Math.max(1, (stageWidth - 2) * scale);

  return (
    <div className="reader-page">
      <header className="reader-toolbar">
        <Link to={`/books/${id}`} className="reader-back" aria-label="Back to book details">
          <ArrowLeft size={20} />
        </Link>

        <div className="reader-title">
          {book?.title || "PDF reader"}
        </div>

        {url && !pdfLoading && !error && (
          <div className="reader-audio-toolbar">
            {speechStatus === "idle" ? (
              <button
                type="button"
                className="pdf-speak-button"
                onClick={() => void startSpeaking()}
                disabled={speechPreparing}
              >
                <Volume2 size={19} />
                <span>{speechPreparing ? "Preparing…" : "Speak PDF"}</span>
              </button>
            ) : (
              <div className="pdf-speech-controls">
                <button
                  type="button"
                  className="pdf-speech-control"
                  onClick={pauseOrResume}
                  aria-label={speechStatus === "paused" ? "Resume" : "Pause"}
                >
                  {speechStatus === "paused" ? <Play size={18} /> : <Pause size={18} />}
                  <span>{speechStatus === "paused" ? "Resume" : "Pause"}</span>
                </button>

                <button
                  type="button"
                  className="pdf-speech-control"
                  onClick={restartSpeaking}
                  aria-label="Restart audio"
                >
                  <RotateCcw size={18} />
                  <span>Restart</span>
                </button>

                <button
                  type="button"
                  className="pdf-speech-control pdf-speech-exit"
                  onClick={stopSpeaking}
                  aria-label="Exit audio"
                >
                  <X size={18} />
                  <span>Exit</span>
                </button>
              </div>
            )}
          </div>
        )}
      </header>

      {loading ? (
        <div className="screen-center">
          <div className="spinner" />
          <p>Preparing your reading space…</p>
        </div>
      ) : error && !url ? (
        <div className="empty-state">
          <h3>Unable to open this book</h3>
          <p>{error}</p>
          <Link className="button button-secondary" to="/books">
            Back to books
          </Link>
        </div>
      ) : (
        <>
          {error && (
            <div className="alert error" role="alert">
              {error}
            </div>
          )}

          <div
            className="pdf-stage"
            ref={stageRef}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchEnd}
          >
            {pdfLoading && (
              <div className="pdf-loading">
                <div className="spinner" />
                <p>Loading PDF for online reading…</p>
              </div>
            )}

            {url && (
              <Document
                file={url}
                onLoadSuccess={onDocumentLoadSuccess}
                onLoadError={onDocumentLoadError}
                loading=""
                error=""
                noData="No PDF was provided."
                className="pdf-document"
              >
                {numPages > 0 && stageWidth > 0 &&
                  Array.from({ length: numPages }, (_, index) => {
                    const page = index + 1;

                    return (
                      <div
                        className="pdf-page-shell"
                        data-page-number={page}
                        key={`${page}-${Math.round(pageWidth)}`}
                      >
                        <Page
                          pageNumber={page}
                          width={pageWidth}
                          renderTextLayer
                          renderAnnotationLayer
                          loading={<div className="pdf-page-loading">Loading page…</div>}
                        />
                        <span className="pdf-page-number">{page}</span>
                      </div>
                    );
                  })}
              </Document>
            )}

            {speechError && (
              <div className="pdf-speech-error" role="alert">
                {speechError}
              </div>
            )}
          </div>

          {numPages > 0 && (
            <div className="reader-page-progress" aria-live="polite">
              {pageNumber} / {numPages}
            </div>
          )}
        </>
      )}
    </div>
  );
}