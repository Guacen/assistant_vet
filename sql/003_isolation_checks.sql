-- =====================================================================
-- 003_isolation_checks.sql — Pruebas de aislamiento multi-tenant.
-- Requiere 001 y 002 aplicados. No deja datos (todo se revierte).
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/003_isolation_checks.sql
-- Si algo falla, lanza EXCEPTION. Si todo pasa, imprime NOTICE 'OK ...'.
-- =====================================================================
DO $$
DECLARE
  a constant uuid := 'a0000000-0000-4000-8000-00000000000a';
  b constant uuid := 'b0000000-0000-4000-8000-00000000000b';
  n integer;
  p numeric;
BEGIN
  -- 1) Mismo SKU en ambos tenants devuelve precio distinto segun tenant
  SELECT price_cop INTO p FROM catalog_items WHERE tenant_id = a AND sku = 'SKU-001';
  IF p <> 38000 THEN RAISE EXCEPTION 'FALLO: precio SKU-001 tenant A = %', p; END IF;
  SELECT price_cop INTO p FROM catalog_items WHERE tenant_id = b AND sku = 'SKU-001';
  IF p <> 189000 THEN RAISE EXCEPTION 'FALLO: precio SKU-001 tenant B = %', p; END IF;

  -- 2) Una busqueda filtrada por tenant no ve filas del otro
  SELECT count(*) INTO n FROM catalog_items WHERE tenant_id = a AND name ILIKE '%taladro%';
  IF n <> 0 THEN RAISE EXCEPTION 'FALLO: tenant A ve productos de B'; END IF;
  SELECT count(*) INTO n FROM catalog_items WHERE tenant_id = b AND name ILIKE '%cafe%';
  IF n <> 0 THEN RAISE EXCEPTION 'FALLO: tenant B ve productos de A'; END IF;

  -- 3) Mismo wa_id => contactos distintos por tenant
  SELECT count(DISTINCT id) INTO n FROM contacts WHERE wa_id = '573000000001';
  IF n <> 2 THEN RAISE EXCEPTION 'FALLO: se esperaban 2 contactos independientes, hay %', n; END IF;

  -- 4) Conversaciones: cada tenant solo ve las suyas
  SELECT count(*) INTO n FROM conversations c JOIN contacts k ON k.id = c.contact_id
   WHERE c.tenant_id <> k.tenant_id;
  IF n <> 0 THEN RAISE EXCEPTION 'FALLO: conversaciones con contacto de otro tenant (%)', n; END IF;

  -- 5) FK compuesta: no se puede enlazar una conversacion de A a un contacto de B
  BEGIN
    INSERT INTO conversations (tenant_id, contact_id, role, content)
    VALUES (a, 'b1000000-0000-4000-8000-000000000001', 'user', 'intento de fuga');
    RAISE EXCEPTION 'FALLO: la BD permitio conversacion cruzada A->B';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL; -- esperado
  END;

  -- 6) FK compuesta en analytics: item de B no puede registrarse bajo tenant A
  BEGIN
    INSERT INTO analytics_events (tenant_id, event_type, item_id)
    SELECT a, 'x', id FROM catalog_items WHERE tenant_id = b LIMIT 1;
    RAISE EXCEPTION 'FALLO: la BD permitio evento cruzado A->item de B';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL; -- esperado
  END;

  -- 7) Limite de 10 aliados activos (se revierte con una excepcion centinela)
  BEGIN
    FOR i IN 1..8 LOOP  -- ya hay 2 activos del seed => llegamos a 10
      INSERT INTO tenants (business_name, phone_number_id, system_prompt)
      VALUES ('tmp ' || i, 'tmp-' || i, 'x');
    END LOOP;
    BEGIN
      INSERT INTO tenants (business_name, phone_number_id, system_prompt)
      VALUES ('tmp 11', 'tmp-11', 'x');
      RAISE EXCEPTION 'FALLO: se permitio el aliado activo #11';
    EXCEPTION WHEN check_violation THEN
      NULL; -- esperado
    END;
    -- Un aliado inactivo SI se permite
    INSERT INTO tenants (business_name, phone_number_id, system_prompt, active)
    VALUES ('tmp inactivo', 'tmp-off', 'x', false);
    RAISE EXCEPTION 'ROLLBACK_SENTINEL';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'ROLLBACK_SENTINEL' THEN RAISE; END IF;
  END;

  RAISE NOTICE 'OK: aislamiento multi-tenant y limite de 10 aliados verificados';
END $$;
