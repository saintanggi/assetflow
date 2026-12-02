-- Recalculate each active item's 14-day stock buffer at the start of each
-- Jakarta calendar month using the preceding 60 days of posted, non-reversed OUT.
-- pg_cron is UTC; schedule 17:00 UTC on days 28-31 so the function runs at
-- 00:00 WIB on the first day of the next month.

CREATE OR REPLACE FUNCTION public.refresh_monthly_stock_buffers()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_local_today date := (now() AT TIME ZONE 'Asia/Jakarta')::date;
  v_period_end date;
  v_period_start date;
  v_updated_count integer;
  v_nonzero_count integer;
  v_total_buffer numeric;
BEGIN
  -- The UTC cron schedule also fires on the 28th-31st; only proceed once
  -- the Jakarta-local date has rolled over to day one.
  IF EXTRACT(DAY FROM v_local_today) <> 1 THEN
    RETURN;
  END IF;

  v_period_end := v_local_today - 1;
  v_period_start := v_local_today - 60;

  WITH shipped AS (
    SELECT ld.item_id, SUM(-ld.qty_change) AS shipped_qty
    FROM public.inventory_ledger ld
    JOIN public.inventory_transactions t ON t.id = ld.transaction_id
    WHERE t.type = 'out'
      AND t.status = 'posted'
      AND t.reversed_at IS NULL
      AND t.transaction_date BETWEEN v_period_start AND v_period_end
      AND ld.qty_change < 0
    GROUP BY ld.item_id
  ), calculated AS (
    SELECT i.id,
           CEIL(COALESCE(s.shipped_qty, 0) / 60.0 * 14) AS buffer_qty
    FROM public.inventory_items i
    LEFT JOIN shipped s ON s.item_id = i.id
    WHERE i.is_active = true
  )
  UPDATE public.inventory_items i
  SET min_stock = c.buffer_qty
  FROM calculated c
  WHERE i.id = c.id
    AND i.min_stock IS DISTINCT FROM c.buffer_qty;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;

  IF v_updated_count > 0 THEN
    SELECT COUNT(*) FILTER (WHERE min_stock > 0), COALESCE(SUM(min_stock), 0)
      INTO v_nonzero_count, v_total_buffer
    FROM public.inventory_items
    WHERE is_active = true;

    INSERT INTO public.audit_logs
      (actor_id, action, entity_type, entity_id, old_data, new_data)
    VALUES
      (NULL, 'UPDATE', 'inventory_items', 'monthly-buffer-' || to_char(v_local_today, 'YYYY-MM'),
       jsonb_build_object('changed_items', v_updated_count),
       jsonb_build_object(
         'method', 'CEIL(previous 60-day posted non-reversed OUT / 60 * 14)',
         'period_start', v_period_start,
         'period_end', v_period_end,
         'updated_items', v_updated_count,
         'items_with_nonzero_buffer', v_nonzero_count,
         'total_buffer_units', v_total_buffer
       ));
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_monthly_stock_buffers() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refresh_monthly_stock_buffers() FROM anon, authenticated;

-- Runs at 00:00 WIB on the first day of each month. The guard in the function
-- makes the other scheduled occurrences no-ops in months with fewer days.
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'monthly-stock-buffer-recalc';

SELECT cron.schedule(
  'monthly-stock-buffer-recalc',
  '0 17 28-31 * *',
  'SELECT public.refresh_monthly_stock_buffers();'
);
