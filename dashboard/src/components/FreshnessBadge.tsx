import { useTranslation } from 'react-i18next';

export function FreshnessBadge({ disputed = false }: { disputed?: boolean }) {
  const { t } = useTranslation();
  return <span className="inline-block select-none bg-muted border border-border px-1.5 py-px text-[13px] text-foreground">
    {t(disputed ? 'card.disputed' : 'card.stale')}
  </span>;
}
