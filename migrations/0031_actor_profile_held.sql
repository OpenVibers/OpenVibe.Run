-- phase: expand
-- What the open session's restore left unconfirmed (sealed like the profile itself): a save from that session keeps
-- the last good copy for those sites, and session storage stays unless a trusted, profile-capable host restored it.
ALTER TABLE run_actor_profiles ADD COLUMN IF NOT EXISTS held TEXT;
