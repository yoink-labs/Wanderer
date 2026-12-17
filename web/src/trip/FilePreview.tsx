import { Download, Eye } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Dialog } from "../components/Dialog";
import type { Attachment } from "../types";
import type { TripStore } from "./useTripStore";

const loadPdf = () => import("pdfjs-dist");

export function PreviewButton({ store, file }: { store: TripStore; file: Attachment }) {
  const [open, setOpen] = useState(false);
  const pdf = file.mime_type?.split(";")[0].toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name);
  const warmUp = () => { if (pdf) void loadPdf().catch(() => {}); };
  return <>
    <button type="button" className="icon-button icon-button--quiet" onClick={() => setOpen(true)}
      onPointerEnter={warmUp} onFocus={warmUp}
      title="Preview" aria-label={`Preview ${file.name}`}><Eye size={16} /></button>
    {open && (pdf
      ? <PdfPreview file={file} store={store} close={() => setOpen(false)} />
      : <Preview file={file} store={store} close={() => setOpen(false)} />)}
  </>;
}

type PreviewProps = { file: Attachment; store: TripStore; close: () => void };

function Preview({ file, store, close }: PreviewProps) {
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const type = file.mime_type?.split(";")[0].toLowerCase() || "";
  const image = /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(type);
  const email = type === "message/rfc822" || /\.eml$/i.test(file.name);
  const plain = /^text\/(plain|calendar|markdown)$/.test(type) || /\.(txt|md|ics)$/i.test(file.name);
  const { readFile } = store;
  useEffect(() => {
    const controller = new AbortController();
    let source = "";
    async function load() {
      const data = await readFile(file.id, controller.signal);
      if (controller.signal.aborted) return;
      // Force unknown types to download. Never render uploaded HTML or SVG as a page.
      source = URL.createObjectURL(data.slice(0, data.size, image ? type : "application/octet-stream"));
      setUrl(source);
      if (email) {
        const { default: PostalMime } = await import("postal-mime");
        const message = await PostalMime.parse(await data.arrayBuffer());
        let body = message.text;
        if (!body && message.html) {
          // Template contents are inert. Only extract text, never mount the markup.
          const template = document.createElement("template");
          template.innerHTML = message.html;
          template.content.querySelectorAll("style,script,head").forEach(node => node.remove());
          template.content.querySelectorAll("br,p,div,tr").forEach(node => node.after("\n"));
          body = template.content.textContent?.trim();
        }
        setText([message.subject, body || "No message text."].filter(Boolean).join("\n\n"));
      } else if (plain) setText(await data.text());
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setError("Couldn’t load this preview. Try again or download the original.");
    });
    return () => {
      controller.abort();
      if (source) URL.revokeObjectURL(source);
    };
  }, [file.id, type, email, image, plain, readFile]);

  return (
    <Dialog open wide onClose={close} title={file.name} className="file-preview"
      footer={url && <a className="button button--secondary" href={url} download={file.name}><Download size={16} /> Download</a>}>
      {error ? <p role="alert">{error}</p> : !url ? <p role="status">Loading preview…</p>
        : image ? <img src={url} alt={file.name} onError={() => setError("This browser can’t display this image.")} />
        : plain || email ? <pre>{text}</pre>
        : <p>Download this file to open it in its original app.</p>}
      {file.note && <details className="record-details"><summary>Notes</summary><p>{file.note}</p></details>}
    </Dialog>
  );
}

function PdfPreview({ file, store, close }: PreviewProps) {
  const { fileUrl } = store;
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);

  useEffect(() => {
    let stopped = false;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      const [pdf, url] = await Promise.all([loadPdf(), fileUrl(file.id)]);
      if (stopped) return;
      pdf.GlobalWorkerOptions.workerSrc = workerUrl;
      task = pdf.getDocument({ url, rangeChunkSize: 256 * 1024, maxImageSize: 32_000_000 });
      const document = await task.promise;
      if (!stopped) setDoc(document);
    }
    void load().catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; void task?.destroy(); };
  }, [file.id, fileUrl]);

  async function download() {
    setDownloading(true);
    setDownloadError(false);
    try {
      const data = doc ? new Uint8Array(await doc.getData()) : await store.readFile(file.id, new AbortController().signal);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  }

  return <Dialog open wide onClose={close} title={file.name} className="file-preview pdf-preview"
    footer={<>
      {downloadError && <span role="alert">Download failed. Try again.</span>}
      <button className="button button--secondary" disabled={downloading} onClick={() => void download()}>
        <Download size={16} /> {downloading ? "Downloading…" : "Download"}
      </button>
    </>}>
    {failed ? <p role="alert">Can’t preview this PDF. Download it to open it locally.</p>
      : doc ? <PdfPages doc={doc} /> : <p role="status">Opening PDF…</p>}
    {file.note && <details className="record-details"><summary>Notes</summary><p>{file.note}</p></details>}
  </Dialog>;
}

function PdfPages({ doc }: { doc: PDFDocumentProxy }) {
  const list = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [nearby, setNearby] = useState(() => new Set([1]));
  // Grow long documents as the reader approaches the end. Avoid allocating a
  // DOM tree proportional to an untrusted PDF's declared page count on open.
  const [count, setCount] = useState(Math.min(20, doc.numPages));

  useEffect(() => {
    const pages = list.current!;
    const scroller = pages.closest<HTMLElement>(".dialog__body");
    let previous = pages.getBoundingClientRect();
    const resize = new ResizeObserver(([{ contentRect }]) => {
      // Keep the reader near the same page when rotating or resizing.
      if (scroller && previous.width !== contentRect.width && previous.height > 0) {
        scroller.scrollTop *= contentRect.height / previous.height;
      }
      previous = contentRect;
      setWidth(Math.round(contentRect.width));
    });
    resize.observe(pages);
    return () => resize.disconnect();
  }, []);

  useEffect(() => {
    const root = list.current!;
    const observer = new IntersectionObserver(entries => {
      setNearby(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const page = Number(entry.target.getAttribute("data-page"));
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
      if (entries.some(entry => entry.isIntersecting && entry.target === root.lastElementChild)) {
        setCount(Math.min(count + 20, doc.numPages));
      }
    }, { root: root.closest(".dialog__body"), rootMargin: "600px 0px" });
    for (const child of root.children) observer.observe(child);
    return () => observer.disconnect();
  }, [doc, count]);

  return <div ref={list} className="pdf-pages">
    {Array.from({ length: count }, (_, index) => (
      <PdfPage key={index} doc={doc} page={index + 1} width={nearby.has(index + 1) ? width : 0} />
    ))}
  </div>;
}

function PdfPage({ doc, page, width }: { doc: PDFDocumentProxy; page: number; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(8.5 / 11);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!width) return;
    let stopped = false;
    let render: RenderTask | undefined;
    let current: PDFPageProxy | undefined;
    async function paint() {
      const pdfPage = await doc.getPage(page);
      const target = canvas.current;
      if (stopped || !target) return;
      current = pdfPage;
      const size = current.getViewport({ scale: 1 });
      setRatio(size.width / size.height);
      const pixels = width * Math.min(window.devicePixelRatio || 1, 2);
      const viewport = current.getViewport({ scale: Math.min(pixels / size.width, 1600 / size.width, 2400 / size.height) });
      target.width = viewport.width;
      target.height = viewport.height;
      render = current.render({ canvas: target, viewport });
      await render.promise;
    }
    void paint().catch(() => { if (!stopped) setFailed(true); });
    return () => {
      stopped = true;
      render?.cancel();
      current?.cleanup();
    };
  }, [doc, page, width]);

  const label = `Page ${page} of ${doc.numPages}`;
  return <figure data-page={page}>
    <figcaption>{label}</figcaption>
    <div className="pdf-sheet" style={{ aspectRatio: ratio }}>
      {failed ? <p role="alert">Couldn’t display this page.</p>
        : width > 0 && <canvas key={width} ref={canvas} aria-label={label} />}
    </div>
  </figure>;
}
