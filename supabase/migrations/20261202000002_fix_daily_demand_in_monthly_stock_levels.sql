-- Correct the daily demand aggregation: include zero-demand days in the
-- 60-day average and population deviation. Without the calendar grid, mean
-- demand would be calculated only on active shipment days and inflate levels.
CREATE OR REPLACE FUNCTION public.refresh_monthly_stock_buffers()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Jakarta')::date;
  v_end date;
  v_start date;
  v_changed integer;
BEGIN
  IF EXTRACT(DAY FROM v_today) <> 1 THEN RETURN; END IF;
  v_end := v_today - 1;
  v_start := v_today - 60;

  WITH days AS (
    SELECT d::date AS demand_day
    FROM generate_series(v_start, v_end, interval '1 day') AS d
  ), daily_out AS (
    SELECT ld.item_id, t.transaction_date AS demand_day,
           SUM(-ld.qty_change)::numeric AS demand
    FROM public.inventory_ledger ld
    JOIN public.inventory_transactions t ON t.id = ld.transaction_id
    WHERE t.type = 'out' AND t.status = 'posted' AND t.reversed_at IS NULL
      AND t.transaction_date BETWEEN v_start AND v_end AND ld.qty_change < 0
    GROUP BY ld.item_id, t.transaction_date
  ), daily_demand AS (
    SELECT i.id AS item_id, days.demand_day, COALESCE(o.demand, 0)::numeric AS demand
    FROM public.inventory_items i
    CROSS JOIN days
    LEFT JOIN daily_out o ON o.item_id = i.id AND o.demand_day = days.demand_day
    WHERE i.is_active
  ), stats AS (
    SELECT item_id, AVG(demand) AS avg_daily_demand,
           COALESCE(stddev_pop(demand), 0) AS daily_sigma
    FROM daily_demand GROUP BY item_id
  ), levels AS (
    SELECT item_id,
      CEIL(GREATEST(avg_daily_demand * 7,
                    1.645 * daily_sigma * sqrt(14.0))) AS safety_qty,
      CEIL(avg_daily_demand * 14 +
           GREATEST(avg_daily_demand * 7,
                    1.645 * daily_sigma * sqrt(14.0))) AS reorder_qty
    FROM stats
  ), changed AS (
    UPDATE public.inventory_items i
    SET safety_stock = COALESCE(l.safety_qty, 0),
        min_stock = COALESCE(l.reorder_qty, 0)
    FROM levels l
    WHERE i.id = l.item_id AND i.is_active
      AND (i.safety_stock IS DISTINCT FROM COALESCE(l.safety_qty, 0)
        OR i.min_stock IS DISTINCT FROM COALESCE(l.reorder_qty, 0))
    RETURNING i.id
  )
  SELECT count(*) INTO v_changed FROM changed;

  IF v_changed > 0 THEN
    INSERT INTO public.audit_logs
      (actor_id, action, entity_type, entity_id, old_data, new_data)
    VALUES
      (NULL, 'UPDATE', 'inventory_items', 'monthly-stock-levels-' || to_char(v_today, 'YYYY-MM'),
       jsonb_build_object('changed_items', v_changed),
       jsonb_build_object(
         'policy', '60-day demand; urgent reserve=max(7-day average, 95% statistical safety over 14-day lead time); reorder point=14-day lead demand+safety reserve',
         'period_start', v_start, 'period_end', v_end,
         'urgent_cover_days', 7, 'supplier_lead_time_days', 14,
         'service_factor_z', 1.645, 'changed_items', v_changed
       ));
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.refresh_monthly_stock_buffers() FROM PUBLIC, anon, authenticated;
