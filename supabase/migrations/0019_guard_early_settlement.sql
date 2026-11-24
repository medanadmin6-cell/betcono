-- 0019: refuse to settle a ticket on an operator match that is not over yet.
--
-- Operator matches (match_id 'cm_<id>') are judged finished by the clock of
-- whichever server runs settlement. A copy of the site on a machine with a
-- fast clock therefore paid out on matches that had not kicked off. These
-- triggers apply the same rule using the database's own clock, so no server's
-- clock can settle early again.
--
-- A match counts as over when the operator has set its result (finished), or
-- when kickoff plus its regulation length has passed. Lengths mirror
-- lib/clock.ts. Real upstream fixtures are not touched.
--
-- Safe to run more than once.

create or replace function custom_match_still_running(p_match_id text)
returns boolean
language sql
stable
as $$
  select exists (
    select 1
    from custom_matches m
    where p_match_id like 'cm\_%'
      and m.id::text = substring(p_match_id from 4)
      and coalesce(m.finished, false) = false
      and now() < m.kickoff + make_interval(mins =>
        case coalesce(m.sport, 'football')
          when 'basketball' then 63
          when 'tennis' then 125
          when 'hockey' then 75
          else 105
        end)
  );
$$;

create or replace function guard_leg_settlement()
returns trigger
language plpgsql
as $$
begin
  if new.result in ('won', 'lost')
     and new.result is distinct from old.result
     and custom_match_still_running(new.match_id) then
    raise exception 'Match % is not over yet; leg not settled', new.match_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists bet_selections_guard_settlement on bet_selections;
create trigger bet_selections_guard_settlement
  before update of result on bet_selections
  for each row execute function guard_leg_settlement();

create or replace function guard_ticket_settlement()
returns trigger
language plpgsql
as $$
begin
  if new.status in ('won', 'lost')
     and old.status = 'pending'
     and exists (
       select 1 from bet_selections s
       where s.bet_id = new.id and custom_match_still_running(s.match_id)
     ) then
    raise exception 'Ticket % has a match that is not over yet; not settled', new.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists bets_guard_settlement on bets;
create trigger bets_guard_settlement
  before update of status on bets
  for each row execute function guard_ticket_settlement();
