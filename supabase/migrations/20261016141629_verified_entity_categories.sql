-- Persist source-verified institutional and geographic identities without misclassifying them as parties.
alter type public.entity_type add value if not exists 'institution';
alter type public.entity_type add value if not exists 'context';
