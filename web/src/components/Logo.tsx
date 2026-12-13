export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className={`logo${compact ? " logo--compact" : ""}`} aria-label="Wanderer">
      <img className="logo__mark" src="/wanderer.svg" alt="" />
      {!compact && <span className="logo__word">Wanderer</span>}
    </span>
  );
}
