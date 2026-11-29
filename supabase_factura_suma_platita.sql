-- Suma REAL plătită dintr-o factură, când diferă de totalul ei (ex. factură de întreținere/utilități
-- de la o asociație, cu un TOTAL mare = sold cumulat + penalizări, din care se achită doar partea
-- lunii curente). Folosită la potrivirea cu Extrasul de cont: când e setată și pozitivă, plata din
-- extras se caută pe ACEASTĂ sumă, nu pe totalul facturii — altfel o plată de 200,07 nu s-ar lega
-- niciodată de o factură cu total 7.810,14. NULL = nimic parțial reținut (se potrivește pe total).
alter table documente add column if not exists suma_platita numeric;
