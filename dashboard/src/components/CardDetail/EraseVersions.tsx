import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../api/apiError';
import { deletedApi } from '../../api/cardApi';
import { DeleteConfirmModal } from '../DeleteConfirmModal/DeleteConfirmModal';

interface Props {
  id: string;
  title: string;
  deleted?: boolean;
  disabled?: boolean;
  onRefresh?: () => void;
  onErased?: () => void;
}

export function EraseVersions({ id, title, deleted, disabled, onRefresh, onErased }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const erase = useMutation({
    mutationFn: () => deletedApi.erase(id, !!deleted),
    onSuccess: () => {
      setOpen(false);
      onErased?.();
      client.removeQueries({ queryKey: ['comparison', id] });
      return client.invalidateQueries();
    },
  });
  const conflict = erase.error instanceof ApiError && erase.error.status === 409;
  function refresh() {
    setOpen(false);
    if (onRefresh) onRefresh();
    else void client.invalidateQueries();
  }
  return <>
    <button className="text-sm text-node-error px-3 py-1.5 hover:bg-muted disabled:opacity-40"
      disabled={disabled || erase.isPending} onClick={() => { erase.reset(); setOpen(true); }}>
      {t('deleted.eraseButton')}
    </button>
    {open && <DeleteConfirmModal title={title} onClose={() => setOpen(false)} onConfirm={conflict ? refresh : () => erase.mutate()}
      refreshOnly={conflict}
      eraseHistory={conflict ? t('deleted.eraseConflict') : t(deleted ? 'deleted.eraseGone' : 'deleted.eraseLive', { title })}
      errorMessage={erase.isError && !conflict ? t('deleted.error') : undefined} isLoading={erase.isPending} />}
  </>;
}
