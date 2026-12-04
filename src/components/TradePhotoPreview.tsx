import { ImageIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { TradePhoto } from '../domain/trading';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './ui/dialog';

export function TradePhotoPreview({
  photo,
  ticket,
}: {
  photo: TradePhoto;
  ticket: number;
}) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFailed(false);
    if (photo.url) {
      setUrl(photo.url);
      return;
    }
    if (!photo.blob) return;
    const objectUrl = URL.createObjectURL(photo.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [open, photo.blob, photo.url]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setUrl(undefined);
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-label={`Открыть фото сделки #${ticket}`}
        >
          <ImageIcon /> Фото
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto bg-white sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>Фото сделки #{ticket}</DialogTitle>
          <DialogDescription className="break-words [overflow-wrap:anywhere]">
            {photo.name}
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <p className="form-error" role="alert">
            Не удалось отобразить фото.
          </p>
        ) : url ? (
          <img
            src={url}
            alt={`Фото сделки #${ticket}`}
            className="mx-auto max-h-[75dvh] max-w-full object-contain"
            onError={() => setFailed(true)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
