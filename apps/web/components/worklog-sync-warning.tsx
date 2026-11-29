export function WorklogSyncWarning({ message, onRetry, disabled }: {
  message: string;
  onRetry: () => void;
  disabled: boolean;
}) {
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#f2c6a8] bg-[#fff2e8] p-3 text-sm text-[#9a3412]">
      <p className="font-semibold">{message}</p>
      <button className="btn btn-secondary" disabled={disabled} onClick={onRetry} type="button">
        Retry
      </button>
    </div>
  );
}
