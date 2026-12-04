import Modal from './Modal';

export default function SidePanel({
  open, width = 520, closeLabel = 'Close', closeOnBackdrop = true, ...props
}) {
  return (
    <Modal
      {...props}
      isOpen={open}
      width={width}
      closeLabel={closeLabel}
      closeOnOverlayClick={closeOnBackdrop}
    />
  );
}
