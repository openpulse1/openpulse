-- Link wards to parent municipalities using PostGIS spatial containment.
-- Each ward centroid is matched to the municipality polygon that contains it.
-- This resolves the MUNICIPALITY_PARENT_NOT_FOUND warnings from the importer
-- which occurred because the 2018 municipality file and 2020 ward file use
-- different municipality code systems.

UPDATE geo_wards w
SET municipality_id = m.id
FROM geo_municipalities m
JOIN geo_boundaries mb
  ON mb.geo_id = m.id
  AND mb.geo_type = 'municipality'
WHERE ST_Within(w.centroid, mb.geom)
  AND w.municipality_id IS NULL;
