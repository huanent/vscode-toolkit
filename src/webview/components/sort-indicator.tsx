import { cn } from 'cn';

export function SortIndicator({ direction }: { direction: 'ascending' | 'descending' | null }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 16" className="h-3 w-2.5 shrink-0 text-(--vscode-descriptionForeground)">
      <path
        d="M6 1 10.5 6.5h-9Z"
        className={cn(
          'transition-opacity',
          direction === 'ascending'
            ? 'fill-current text-(--vscode-foreground)'
            : 'fill-current opacity-30 group-hover:opacity-70',
        )}
      />
      <path
        d="M6 15 10.5 9.5h-9Z"
        className={cn(
          'transition-opacity',
          direction === 'descending'
            ? 'fill-current text-(--vscode-foreground)'
            : 'fill-current opacity-30 group-hover:opacity-70',
        )}
      />
    </svg>
  );
}
