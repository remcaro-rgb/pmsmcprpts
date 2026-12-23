"use client";

/** Figures already written as text, in rows and columns; the numeric columns line up on the right.
 * Used under charts ("Show data") and by the tables the assistant composes (app/genui.tsx). */
export type Figures = { columns: string[]; rows: string[][]; numeric: boolean[] };

export default function FiguresTable({ table, className = "" }: { table: Figures; className?: string }) {
  return (
    <div className={`max-h-72 overflow-auto ${className}`}>
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-stone-100 dark:bg-stone-900">
          <tr>
            {table.columns.map((c, i) => (
              <th
                key={i}
                className={`px-3 py-1.5 font-medium text-stone-600 dark:text-stone-300 ${table.numeric[i] ? "text-right" : "text-left"}`}
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {table.rows.map((row, r) => (
            <tr key={r} className="border-t border-black/5 dark:border-white/5">
              {row.map((cell, i) => (
                <td key={i} className={`whitespace-nowrap px-3 py-1 ${table.numeric[i] ? "text-right" : ""}`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
