// LinkedIn Inbox → Run DM: the flow chart (Step 1 … Step 8, the Yes / No / Pending branches of Step 4) with the
// step the run is on highlighted. Also the compact numbered list used in the live panel.

type FlowStep = { key: string; n: string; name: string; hint: string };

function Box({ s, active, diamond = false }: { s: FlowStep; active: boolean; diamond?: boolean }) {
  return (
    <div
      data-step={s.key}
      aria-current={active ? "step" : undefined}
      className={`relative w-full max-w-[240px] rounded-xl border px-3 py-2 text-center text-sm transition ${
        active ? "border-accent bg-accent-soft text-accent-ink shadow-card ring-2 ring-accent/40" : "border-line/70 bg-surface text-ink"
      } ${diamond ? "rounded-[18px] border-dashed" : ""}`}
    >
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">Step {s.n}</div>
      <div className="font-semibold">{s.name}</div>
      <div className="text-xs text-slate-600">{s.hint}</div>
    </div>
  );
}

const Arrow = ({ label }: { label?: string }) => (
  <div className="flex flex-col items-center py-1 text-slate-550" aria-hidden="true">
    {label && <span className="text-[11px] font-semibold uppercase tracking-[0.06em]">{label}</span>}
    <span className="text-base leading-none">↓</span>
  </div>
);

export function RunFlowChart({ flow, active }: { flow: FlowStep[]; active: string | null }) {
  const by = Object.fromEntries(flow.map((s) => [s.key, s])) as Record<string, FlowStep>;
  const box = (key: string, diamond = false) => (by[key] ? <Box s={by[key]!} active={active === key} diamond={diamond} /> : null);
  return (
    <figure aria-label="Run DM flow" className="rounded-2xl border border-line/70 bg-surface-muted p-4">
      <div className="flex flex-col items-center">
        {box("write")}
        <Arrow />
        {box("open_linkedin")}
        <Arrow />
        {box("messaging")}
        <Arrow />
        {box("connected", true)}
        <div className="mt-1 grid w-full max-w-[560px] grid-cols-3 items-start gap-2">
          <div className="flex flex-col items-center">
            <Arrow label="Yes" />
            {box("send_dm")}
          </div>
          <div className="flex flex-col items-center">
            <Arrow label="No" />
            {box("send_request")}
          </div>
          <div className="flex flex-col items-center text-center text-xs text-slate-600">
            <Arrow label="Pending" />
            <span className="rounded-lg border border-dashed border-line/70 px-2 py-1">Skip → Step 7</span>
          </div>
        </div>
        <Arrow />
        {box("limits")}
        <Arrow />
        {box("log")}
        <Arrow />
        {box("next")}
        <p className="mt-2 text-center text-xs text-slate-600">↺ back to Step 4 for the next contact, or stop: queue empty, cap reached, outside the window, Stop, or a safety pause.</p>
      </div>
    </figure>
  );
}

/** The same steps as a numbered list, the current one highlighted (the live panel). */
export function RunStepList({ flow, active }: { flow: FlowStep[]; active: string | null }) {
  return (
    <ol aria-label="Run DM steps" className="grid gap-1.5 sm:grid-cols-3 lg:grid-cols-9">
      {flow.map((s) => {
        const on = s.key === active;
        return (
          <li
            key={s.key}
            data-step={s.key}
            aria-current={on ? "step" : undefined}
            className={`rounded-lg border px-2 py-1.5 text-xs ${on ? "border-accent bg-accent-soft font-semibold text-accent-ink ring-2 ring-accent/40" : "border-line/70 bg-surface text-slate-600"}`}
          >
            <span className="block text-[10px] uppercase tracking-[0.06em]">Step {s.n}</span>
            {s.name}
          </li>
        );
      })}
    </ol>
  );
}
