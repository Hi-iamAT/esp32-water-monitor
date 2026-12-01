export function Card({
  title,
  subtitle,
  action,
  children,
  className = "",
}: {
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`rounded-2xl border border-[#e3dfd7] bg-[#fffefa] p-5 shadow-[0_1px_3px_rgba(19,42,62,0.05)] ${className}`}
    >
      {(title || action) && (
        <header className="mb-4 flex items-start justify-between gap-3">
          <div>
            {title && (
              <h2 className="text-base font-semibold text-[#132a3e]">{title}</h2>
            )}
            {subtitle && (
              <p className="mt-0.5 text-xs text-[#5b7083]">{subtitle}</p>
            )}
          </div>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  sub,
  accent = false,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl border p-5 shadow-[0_1px_3px_rgba(19,42,62,0.05)] ${
        accent
          ? "border-[#b8dce8] bg-gradient-to-br from-[#e7f5f9] via-[#fffefa] to-[#fdf4e7]"
          : "border-[#e3dfd7] bg-[#fffefa]"
      }`}
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-[#5b7083]">
        {label}
      </p>
      <p className="mt-2 text-3xl font-bold tracking-tight text-[#132a3e]">
        {value}
      </p>
      {sub && <p className="mt-1 text-xs text-[#5b7083]">{sub}</p>}
    </div>
  );
}

export function EmptyState({
  title,
  message,
  action,
}: {
  title: string;
  message: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-dashed border-slate-300 bg-white/50 p-10 text-center">
      <p className="text-sm font-semibold text-slate-700">{title}</p>
      <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">{message}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
