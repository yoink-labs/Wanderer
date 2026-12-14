import { Download, Eye } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { Dialog } from "../components/Dialog";
import type { Attachment } from "../types";
import type { TripStore } from "./useTripStore";

export function PreviewButton({ store, file }: { store: TripStore; file: Attachment }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="icon-button icon-button--quiet" onClick={() => setOpen(true)}
      title="Preview" aria-label={`Preview ${file.name}`}><Eye size={16} /></button>
    {open && <Preview file={file} store={store} close={() => setOpen(false)} />}
  </>;
}

function Preview({ file, store, close }: { file: Attachment; store: TripStore; close: () => void }) {
  const [blob, setBlob] = useState<Blob>();
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const type = file.mime_type?.split(";")[0].toLowerCase() || "";
  const image = /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(type);
  const pdf = type === "application/pdf" || /\.pdf$/i.test(file.name);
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
      setBlob(data);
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
      {error ? <p role="alert">{error}</p> : !blob ? <p role="status">Loading preview…</p>
        : pdf ? <PdfPages data={blob} />
        : image ? <img src={url} alt={file.name} onError={() => setError("This browser can’t display this image.")} />
        : plain || email ? <pre>{text}</pre>
        : <p>Download this file to open it in its original app.</p>}
      {file.note && <details className="record-details"><summary>Notes</summary><p>{file.note}</p></details>}
    </Dialog>
  );
}

function PdfPages({ data }: { data: Blob }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let stopped = false;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      const [pdf, worker, bytes] = await Promise.all([
        import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url"), data.arrayBuffer(),
      ]);
      if (stopped) return;
      pdf.GlobalWorkerOptions.workerSrc = worker.default;
      task = pdf.getDocument({ data: new Uint8Array(bytes), maxImageSize: 32_000_000 });
      const document = await task.promise;
      if (!stopped) setDoc(document);
    }
    void load().catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; void task?.destroy(); };
  }, [data]);

  useEffect(() => {
    if (!doc) return;
    let stopped = false;
    let render: RenderTask | undefined;
    void doc.getPage(page).then(current => {
      if (!canvas.current || stopped) return;
      const size = current.getViewport({ scale: 1 });
      const viewport = current.getViewport({ scale: Math.min(1600 / size.width, 2400 / size.height) });
      canvas.current.width = viewport.width;
      canvas.current.height = viewport.height;
      render = current.render({ canvas: canvas.current, viewport });
      return render.promise;
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; render?.cancel(); };
  }, [doc, page]);

  if (failed) return <p role="alert">Can’t preview this PDF. Download it to open it locally.</p>;
  if (!doc) return <p role="status">Opening PDF…</p>;
  return <>
    {doc.numPages > 1 && <div className="pdf-pages">
      <button className="text-link" onClick={() => setPage(page - 1)} disabled={page === 1}>Previous</button>
      <span aria-live="polite">{page} / {doc.numPages}</span>
      <button className="text-link" onClick={() => setPage(page + 1)} disabled={page === doc.numPages}>Next</button>
    </div>}
    <canvas ref={canvas} aria-label={`PDF page ${page}`} />
  </>;
}
