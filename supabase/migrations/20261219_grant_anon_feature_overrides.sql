-- OrdoMail — Corrige le lien de dépôt d'ordonnance (?patient=&t=) cassé pour
-- TOUTES les pharmacies depuis le 13/10/2026 (19/12/2026). La migration
-- 20261013_feature_overrides.sql a ajouté la colonne `feature_overrides` à
-- `pharmacies`, lue par fetchPharmaciePublic() (src/lib/supabase/pharmacies.js)
-- pour la page patient publique — mais le GRANT SELECT par colonne posé par
-- 20260723_phase1_security.sql (qui liste explicitement les colonnes lisibles
-- par `anon`) n'a jamais été mis à jour pour l'inclure. PostgREST renvoie alors
-- "permission denied for table pharmacies" (42501) dès que cette colonne est
-- demandée, et le patient scannant le QR code atterrit silencieusement sur la
-- page d'accueil (App.jsx catch → setRoute("landing")).
--
-- Confirmé en reproduisant la requête REST publique en conditions réelles
-- (clé anon de production, déjà publique dans le bundle JS livré au navigateur) :
--   select=id,nom,couleur,email_reception,sonnette_active,plan            → OK
--   select=feature_overrides                                              → 42501
BEGIN;

GRANT SELECT (feature_overrides) ON pharmacies TO anon;

COMMIT;
