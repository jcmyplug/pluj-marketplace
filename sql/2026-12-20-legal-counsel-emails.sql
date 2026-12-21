-- 20 Dec 2026 — counsel: "Extension of promise is modification to existing
-- agreement." The booking emails said "Cancellations must be made at least 48
-- hours before the event" and that cancelling needs the other side's approval.
-- Neither is what the Cancellations and refunds page says (only changes need
-- approval; with payment off, cancelling is between host and vendor). The
-- emails now point to the page instead of restating it, in English and Spanish.
do $$
declare
  fn text; d text;
  old1 text := 'This booking has been cancelled. Cancellations must be made at least 48 hours before the event.';
  new1 text := 'This booking has been cancelled. What happens to any payment is set out on the Cancellations and refunds page on pluj.us.';
  old2 text := 'Need to change or cancel? Either party can request it up to 48 hours before the event, and the other side must approve.';
  new2 text := 'Need to change the booking? Either party can ask up to 48 hours before the event, and the other side must approve. Cancelling follows the Cancellations and refunds page on pluj.us.';
begin
  foreach fn in array array['public.booking_email_html', 'public.send_booking_reminders'] loop
    d := pg_get_functiondef(fn::regproc);
    if position(old2 in d) = 0 then raise exception '% does not contain the change/cancel sentence', fn; end if;
    d := replace(replace(d, old1, new1), old2, new2);
    execute d;
  end loop;
  if position(old1 in pg_get_functiondef('public.booking_email_html'::regproc)) > 0 then
    raise exception 'booking_email_html still has the old cancellation sentence';
  end if;

  update public.email_phrases set en = new1,
    es = 'Esta reserva fue cancelada. Lo que pasa con cualquier pago está en la página de Cancelaciones y reembolsos en pluj.us.'
   where en = old1;
  update public.email_phrases set en = new2,
    es = '¿Necesitas cambiar la reserva? Cualquiera de las dos partes puede pedirlo hasta 48 horas antes del evento, y la otra parte debe aprobarlo. Las cancelaciones siguen la página de Cancelaciones y reembolsos en pluj.us.'
   where en = old2;
end $$;
