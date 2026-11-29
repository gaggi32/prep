// How far away a pack's exam is, in rust in the last days before it.

import { examDay, formatDate } from '@/lib/app/format';

export function ExamDate({ date }: { date: string | null }) {
  const day = examDay(date);
  if (!date || !day) return null;
  return (
    <span className={day.soon ? 'rt-rust' : undefined} title={`Exam: ${formatDate(date)}`}>
      exam {day.text}
    </span>
  );
}
