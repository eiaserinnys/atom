import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { deletedApi } from '../../api/cardApi';
import { DeleteConfirmModal } from '../DeleteConfirmModal/DeleteConfirmModal';

interface Props {
  id: string;
  title: string;
  deleted?: boolean;
  disabled?: boolean;
  onErased?: () => void;
}

export function EraseVersions({ id, title, deleted, disabled, onErased }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const erase = useMutation({
    mutationFn: () => deletedApi.erase(id),
    onSuccess: () => {
      setOpen(false);
      onErased?.();
      client.removeQueries({ queryKey: ['comparison', id] });
      return client.invalidateQueries();
    },
  });
  return <>
    <button className="text-sm text-node-error px-3 py-1.5 hover:bg-muted disabled:opacity-40"
      disabled={disabled || erase.isPending} onClick={() => { erase.reset(); setOpen(true); }}>
      {t('deleted.eraseButton')}
    </button>
    {open && <DeleteConfirmModal title={title} onClose={() => setOpen(false)} onConfirm={() => erase.mutate()}
      eraseHistory={t(deleted ? 'deleted.eraseGone' : 'deleted.eraseLive', { title })}
      errorMessage={erase.isError ? t('deleted.error') : undefined} isLoading={erase.isPending} />}
  </>;
}
