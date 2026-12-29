"use client";

import { useState } from "react";
import type { Book } from "@/types";
import type { GrabState } from "@/state/grab";
import { CheckIcon, ChevronIcon, DownloadIcon } from "./icons";

interface BookCardProps {
  book: Book;
  grab: GrabState;
  onGrab: (book: Book) => void;
  onRetry: (bookId: string) => void;
  mamBaseUrl: string;
}

const formatDate = (added: string | null): string | null => {
  if (!added) return null;
  const iso = added.includes("T") ? added : added.replace(" ", "T") + "Z";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return added;
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
};

const LANGUAGE_NAMES: Record<string, string> = {
  ENG: "English",
  SPA: "Spanish",
  GER: "German",
  FRE: "French",
  ITA: "Italian",
  DUT: "Dutch",
  POR: "Portuguese",
  RUS: "Russian",
  JPN: "Japanese",
  CHI: "Chinese",
  DAN: "Danish",
  SWE: "Swedish",
  NOR: "Norwegian",
  FIN: "Finnish",
  POL: "Polish",
};

export default function BookCard({ book, grab, onGrab, onRetry, mamBaseUrl }: BookCardProps) {
  const [showDetails, setShowDetails] = useState(false);
  const addedLabel = formatDate(book.added);
  const isAudiobook = book.category === "audiobook";
  const nonEnglish = book.langCode && book.langCode !== "ENG";
  const isUsenet = book.source === "usenet";
  // Usenet audiobooks are assembled into one tagged m4b by the server once downloaded.
  const formatLabel = book.format === "nzb" ? (isAudiobook ? "→ M4B" : "NZB") : book.format.toUpperCase();
  const clientName = (client?: "transmission" | "sabnzbd") =>
    client === "sabnzbd" || (!client && isUsenet) ? "SABnzbd" : "Transmission";
  const detailsUrl = isUsenet ? book.infoUrl : `${mamBaseUrl}/t/${book.id}`;

  let buttonLabel: React.ReactNode;
  let disabled = false;
  switch (grab.status) {
    case "idle":
      buttonLabel = (
        <>
          <DownloadIcon /> Download
        </>
      );
      break;
    case "sending":
      buttonLabel = (
        <>
          <span className="spinner" aria-hidden="true" /> Sending to {clientName()}…
        </>
      );
      disabled = true;
      break;
    case "added":
      buttonLabel = (
        <>
          <CheckIcon /> {grab.client === "sabnzbd" || (!grab.client && isUsenet) ? "Sent to" : "Added to"}{" "}
          {clientName(grab.client)}
        </>
      );
      disabled = true;
      break;
    case "duplicate":
      buttonLabel = (
        <>
          <CheckIcon /> Already in {clientName(grab.client)}
        </>
      );
      disabled = true;
      break;
    case "error":
      buttonLabel = "Retry download";
      break;
  }

  return (
    <article
      className="card"
      data-testid="book-card"
      data-book-id={book.id}
      data-category={book.category}
      data-source={book.source}
      data-lang={book.langCode ?? ""}
      data-grab-status={grab.status}
      aria-labelledby={`book-title-${book.id}`}
    >
      <div className="card__badges">
        <span className={`badge badge--${book.category}`}>
          {isAudiobook ? "Audiobook" : "Ebook"}
        </span>
        <span className="badge">{formatLabel}</span>
        <span className={`badge badge--${book.source}`} data-testid="source-badge" title={isUsenet ? `Usenet via ${book.indexer ?? "Prowlarr"}` : "MyAnonyMouse"}>
          {isUsenet ? (book.indexer ?? "Usenet") : "MAM"}
        </span>
        {nonEnglish && (
          <span className="badge" data-testid="lang-badge">
            {LANGUAGE_NAMES[book.langCode!] ?? book.langCode}
          </span>
        )}
        {book.size && <span className="card__size">{book.size}</span>}
      </div>

      <h3 className="card__title" id={`book-title-${book.id}`}>
        {detailsUrl ? (
          <a
            href={detailsUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={isUsenet ? `Open on ${book.indexer ?? "the indexer"}` : "Open on MyAnonyMouse"}
          >
            {book.title}
          </a>
        ) : (
          book.title
        )}
      </h3>

      <p className="card__meta">
        by <strong>{book.author}</strong>
      </p>
      {isAudiobook && book.narrator && (
        <p className="card__meta card__meta--small">Narrated by {book.narrator}</p>
      )}
      {book.length && <p className="card__meta card__meta--small">Duration {book.length}</p>}

      {isUsenet ? (
        <div className="stats" aria-label="Usenet statistics">
          <div className="stat">
            <span className="stat__value stat__value--seed">{book.completed.toLocaleString()}</span>
            <span className="stat__label">Grabs</span>
          </div>
          <div className="stat">
            <span className="stat__value">{addedLabel ?? "—"}</span>
            <span className="stat__label">Posted</span>
          </div>
          <div className="stat">
            <span className="stat__value">{book.indexer ?? "Usenet"}</span>
            <span className="stat__label">Indexer</span>
          </div>
        </div>
      ) : (
        <div className="stats" aria-label="Swarm statistics">
          <div className="stat">
            <span className="stat__value stat__value--seed">{book.seeders.toLocaleString()}</span>
            <span className="stat__label">Seeders</span>
          </div>
          <div className="stat">
            <span className="stat__value stat__value--leech">{book.leechers.toLocaleString()}</span>
            <span className="stat__label">Leechers</span>
          </div>
          <div className="stat">
            <span className="stat__value">{book.completed.toLocaleString()}</span>
            <span className="stat__label">Downloads</span>
          </div>
        </div>
      )}

      {(addedLabel || book.tags || book.releaseTitle) && (
        <>
          <button
            type="button"
            className="card__details-toggle"
            onClick={() => setShowDetails((v) => !v)}
            aria-expanded={showDetails}
            data-testid="details-toggle"
          >
            {showDetails ? "Hide details" : "More details"}
            <ChevronIcon
              style={{
                transform: showDetails ? "rotate(180deg)" : undefined,
                transition: "transform 150ms",
              }}
            />
          </button>
          {showDetails && (
            <div className="card__details" data-testid="details">
              {addedLabel && <div>Added {addedLabel}</div>}
              {book.tags && <div>Tags: {book.tags}</div>}
              {book.releaseTitle && <div>Release: {book.releaseTitle}</div>}
              {book.langCode && <div>Language: {LANGUAGE_NAMES[book.langCode] ?? book.langCode}</div>}
            </div>
          )}
        </>
      )}

      <div className="grab">
        <button
          type="button"
          className="grab__button"
          data-status={grab.status}
          data-testid="grab-button"
          disabled={disabled}
          onClick={() => {
            if (grab.status === "error") onRetry(book.id);
            onGrab(book);
          }}
        >
          {buttonLabel}
        </button>
        {grab.status === "error" && (
          <p className="grab__message grab__message--error" role="alert" data-testid="grab-message">
            {grab.message}
          </p>
        )}
      </div>
    </article>
  );
}
