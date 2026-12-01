import type { CalendarItem } from "../../api/client";

export function CalendarPanel({ items }: { items: CalendarItem[] }) {
  return (
    <section
      aria-label="Calendar commitments"
      className="rounded-xl border border-slate-700 bg-slate-900 p-5"
    >
      <h2 className="text-lg font-semibold">Calendar commitments</h2>
      <p className="mt-1 text-sm text-slate-400">
        Commitments need confirmation before any calendar write.
      </p>
      <ul className="mt-4 space-y-2">
        {items.map((item) => (
          <li key={item.id} className="rounded-md bg-slate-800 px-3 py-2">
            <span className="font-medium">{item.title}</span>
            <span className="ml-2 text-sm text-slate-400">{item.startsAt}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
