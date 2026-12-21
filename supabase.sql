-- Alternativa de persistência no Supabase já criado (projeto Scørp).
-- Rodar uma vez no SQL Editor do Supabase; depois, no Render, definir
-- SUPABASE_URL=https://amshpdewxunrvlpofhdx.supabase.co e SUPABASE_SERVICE_KEY.
create table if not exists public.scorp_test_kv (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.scorp_test_kv enable row level security;
-- Sem policies públicas: só a service key (servidor) acessa.
