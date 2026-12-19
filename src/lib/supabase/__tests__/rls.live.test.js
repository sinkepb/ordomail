// Tests RLS "live" — vérifient le comportement RÉEL des policies contre le
// projet Supabase (pas des assertions sur le contenu de migrations SQL, qui ne
// prouvent rien sur ce qui est effectivement appliqué en base — voir le
// dossier d'audit du 27/07/2026 : plusieurs bugs de production cette semaine
// (offre_interets, stories_content, pin_verification_attempts/submission_log)
// n'ont été détectés que par des appels REST directs, jamais par une simple
// relecture des fichiers de migration).
//
// Nécessite des secrets dédiés (jamais les vraies clés de prod dans .env.local
// commité) :
//   RLS_TEST_SUPABASE_URL          (à défaut : VITE_SUPABASE_URL)
//   RLS_TEST_ANON_KEY              (à défaut : VITE_SUPABASE_ANON_KEY)
//   RLS_TEST_SERVICE_ROLE_KEY      (requis — bypass RLS pour poser/vérifier les fixtures)
//   RLS_TEST_JWT_SECRET            (requis — doit être le même ORDOMAIL_JWT_SECRET que la prod/staging visée)
//
// Sans RLS_TEST_SERVICE_ROLE_KEY et RLS_TEST_JWT_SECRET, toute la suite est
// SKIPPÉE (ne bloque jamais un contributeur sans accès à ces secrets, mais
// tourne en CI dès qu'ils sont configurés comme secrets du dépôt).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { signToken } from '../../../../supabase/functions/_shared/jwt.ts';

const SUPABASE_URL = process.env.RLS_TEST_SUPABASE_URL || import.meta.env?.VITE_SUPABASE_URL;
const ANON_KEY      = process.env.RLS_TEST_ANON_KEY || import.meta.env?.VITE_SUPABASE_ANON_KEY;
const SERVICE_KEY   = process.env.RLS_TEST_SERVICE_ROLE_KEY;
const JWT_SECRET     = process.env.RLS_TEST_JWT_SECRET;

const canRun = Boolean(SUPABASE_URL && ANON_KEY && SERVICE_KEY && JWT_SECRET);

describe.skipIf(!canRun)('RLS live — offre_interets, rate-limit, stories_content, admin RPC', () => {
  let anon, service;
  let testPharmacieId;
  const TEST_EMAIL = `rls-test-${Date.now()}@ordomail-test.invalid`;

  beforeAll(async () => {
    anon = createClient(SUPABASE_URL, ANON_KEY);
    service = createClient(SUPABASE_URL, SERVICE_KEY);

    const { data: ph, error } = await service.from('pharmacies')
      .insert({ nom: '__RLS_TEST__', email: TEST_EMAIL })
      .select('id').single();
    if (error) throw new Error(`Fixture pharmacie : ${error.message}`);
    testPharmacieId = ph.id;
  });

  afterAll(async () => {
    if (testPharmacieId) {
      // ON DELETE CASCADE nettoie offre_interets/appels_patient/story_metrics liés.
      await service.from('pharmacies').delete().eq('id', testPharmacieId);
    }
  });

  describe('offre_interets — marquage d\'intérêt patient', () => {
    const codePatient = '9RL' ; // 3 chiffres + 1 lettre, format réel généré côté patient
    const dateJour = new Date().toISOString().split('T')[0];

    afterAll(async () => {
      await service.from('offre_interets').delete().eq('pharmacie_id', testPharmacieId);
    });

    // @fix 23/09/2026 (audit critique) — ce test documentait volontairement un
    // comportement permissif (anon INSERT/UPDATE directs, policies
    // USING(true)) jamais retiré après le passage de l'écriture réelle vers
    // toggle-interet (clé de service, vérifie isValidPatientCode) le
    // 27/07/2026 : n'importe qui avec la clé anon publique pouvait écrire des
    // intérêts patients pour n'importe quelle pharmacie. Les policies
    // interets_patient_insert/interets_patient_upsert sont supprimées
    // (20260923_audit_critiques_rls.sql) — ce test vérifie maintenant
    // l'absence d'accès direct, pas sa présence. Le marquage/retrait
    // d'intérêt réel continue de fonctionner via toggle-interet (clé de
    // service, bypass RLS), inchangé.
    it('anon ne peut PAS INSERT directement (doit passer par toggle-interet)', async () => {
      const { error } = await anon.from('offre_interets').insert({
        pharmacie_id: testPharmacieId, code_patient: codePatient,
        offre_id: null, offre_titre: 'Offre de test', date_jour: dateJour, actif: true,
      });
      expect(error).not.toBeNull();
    });

    it('anon ne peut PAS UPDATE directement (doit passer par toggle-interet)', async () => {
      await service.from('offre_interets').insert({
        pharmacie_id: testPharmacieId, code_patient: codePatient,
        offre_id: null, offre_titre: 'Offre de test', date_jour: dateJour, actif: true,
      });
      const { error } = await anon.from('offre_interets')
        .update({ actif: false })
        .eq('pharmacie_id', testPharmacieId)
        .eq('code_patient', codePatient)
        .eq('date_jour', dateJour);
      // RLS refuse silencieusement (pas d'erreur HTTP, 0 ligne affectée) —
      // la preuve du blocage est que la valeur en base reste inchangée.
      expect(error).toBeNull();
      const { data } = await service.from('offre_interets')
        .select('actif').eq('pharmacie_id', testPharmacieId).eq('code_patient', codePatient).single();
      expect(data.actif).toBe(true);
    });

    it('anon ne peut PAS lire la table (aucune policy SELECT pour anon)', async () => {
      const { data, error } = await anon.from('offre_interets')
        .select('*').eq('pharmacie_id', testPharmacieId);
      // RLS filtre silencieusement (pas d'erreur), la ligne existe pourtant
      // (confirmée côté service role juste au-dessus) — la preuve du blocage
      // est l'écart entre les deux lectures.
      expect(error).toBeNull();
      expect(data).toHaveLength(0);
    });
  });

  // @fix 24/09/2026 (audit) — la policy "audit_logs_insert" (WITH CHECK(true))
  // autorisait n'importe qui avec la clé anon à écrire dans le journal
  // d'audit de n'importe quelle pharmacie. Fermée (20260924_audit_logs_close_
  // open_insert.sql) : l'écriture passe désormais exclusivement par
  // secure-data:audit_log_create (clé de service, appelant vérifié).
  describe('audit_logs — écriture fermée au client', () => {
    it('anon ne peut PAS INSERT directement (doit passer par secure-data:audit_log_create)', async () => {
      const { error } = await anon.from('audit_logs').insert({
        pharmacie_id: testPharmacieId, action: 'login',
      });
      expect(error).not.toBeNull();
    });
  });

  describe('pin_verification_attempts / submission_log — rate-limit non contournable', () => {
    let attemptId, logId;

    beforeAll(async () => {
      const { data: a } = await service.from('pin_verification_attempts')
        .insert({ pharmacie_id: testPharmacieId }).select('id').single();
      attemptId = a.id;
      const { data: l } = await service.from('submission_log')
        .insert({ pharmacie_id: testPharmacieId }).select('id').single();
      logId = l.id;
    });

    it('anon ne peut pas lire pin_verification_attempts (GRANT SELECT révoqué, pas seulement filtré par RLS)', async () => {
      const { error } = await anon.from('pin_verification_attempts').select('*').eq('id', attemptId);
      expect(error?.code).toBe('42501');
    });

    it('anon ne peut pas supprimer pin_verification_attempts (le compteur de rate-limit doit survivre)', async () => {
      await anon.from('pin_verification_attempts').delete().eq('id', attemptId);
      const { data } = await service.from('pin_verification_attempts').select('id').eq('id', attemptId);
      expect(data).toHaveLength(1); // toujours là
    });

    it('anon ne peut pas lire submission_log (GRANT SELECT révoqué, pas seulement filtré par RLS)', async () => {
      const { error } = await anon.from('submission_log').select('*').eq('id', logId);
      expect(error?.code).toBe('42501');
    });

    it('anon ne peut pas supprimer submission_log (le compteur de rate-limit doit survivre)', async () => {
      await anon.from('submission_log').delete().eq('id', logId);
      const { data } = await service.from('submission_log').select('id').eq('id', logId);
      expect(data).toHaveLength(1);
    });
  });

  // @fix 19/12/2026 — incident production : la colonne `feature_overrides`
  // (20261013_feature_overrides.sql) a été ajoutée au SELECT public de
  // fetchPharmaciePublic() (src/lib/supabase/pharmacies.js, lu par toute page
  // patient ouverte via ?patient=&t= ou ?qr=) sans mettre à jour la liste
  // blanche de colonnes GRANT SELECT ... TO anon posée le 23/07/2026
  // (20260723_phase1_security.sql). Résultat : "permission denied for table
  // pharmacies" (42501) pour TOUTES les pharmacies pendant plus de deux mois,
  // silencieux côté client (App.jsx retombe sur setRoute("landing") sans
  // afficher d'erreur) — repéré seulement via un signalement terrain.
  // Ce test réplique EXACTEMENT le select de fetchPharmaciePublic : toute
  // colonne ajoutée là-bas sans GRANT correspondant doit le faire échouer
  // immédiatement, plutôt que silencieusement en prod. Voir CLAUDE.md
  // ("Colonnes publiques lisibles par anon") pour la règle à suivre.
  describe('pharmacies — colonnes publiques (fetchPharmaciePublic) toujours accordées à anon', () => {
    it('le SELECT exact utilisé par la page patient publique ne renvoie pas 42501', async () => {
      const { error } = await anon.from('pharmacies')
        .select('id, nom, couleur, email_reception, sonnette_active, plan, feature_overrides')
        .eq('id', testPharmacieId)
        .maybeSingle();
      expect(error).toBeNull();
    });
  });

  describe('stories_content — catalogue public en lecture, actif uniquement', () => {
    let storyId;

    beforeAll(async () => {
      const { data } = await service.from('stories_content')
        .insert({ titre: '__RLS_TEST_STORY__', type: 'info', contenu: 'x', actif: true })
        .select('id').single();
      storyId = data.id;
    });

    afterAll(async () => {
      if (storyId) await service.from('stories_content').delete().eq('id', storyId);
    });

    it('anon voit une story active', async () => {
      const { data, error } = await anon.from('stories_content').select('id').eq('id', storyId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });

    it('anon ne voit plus une story désactivée', async () => {
      await service.from('stories_content').update({ actif: false }).eq('id', storyId);
      const { data } = await anon.from('stories_content').select('id').eq('id', storyId);
      expect(data).toHaveLength(0);
    });
  });

  describe('Fonctions admin — non exécutables directement par anon', () => {
    it('verify_admin_login refuse anon (EXECUTE révoqué de PUBLIC)', async () => {
      const { error } = await anon.rpc('verify_admin_login', { p_email: 'x@x.fr', p_password: 'x' });
      expect(error).not.toBeNull();
    });

    it('verify_admin_password refuse anon', async () => {
      const { error } = await anon.rpc('verify_admin_password', { p_email: 'x@x.fr', p_password: 'x' });
      expect(error).not.toBeNull();
    });

    it('check_admin_password refuse anon', async () => {
      const { error } = await anon.rpc('check_admin_password', { p_hash: 'x', p_password: 'x' });
      expect(error).not.toBeNull();
    });
  });

  describe('Storage — buckets privés', () => {
    it('ordonnances-files et logos-pharmacies ne sont pas publics', async () => {
      const { data, error } = await service.storage.listBuckets();
      expect(error).toBeNull();
      const byId = Object.fromEntries((data || []).map(b => [b.id, b]));
      expect(byId['ordonnances-files']?.public).toBe(false);
      expect(byId['logos-pharmacies']?.public).toBe(false);
    });
  });

  describe('Jeton vendeur — secure-data scope correctement à sa pharmacie', () => {
    it('un jeton vendeur valide pour la pharmacie de test obtient ses propres infos', async () => {
      const token = await signToken({ role: 'vendeur', pharmacie_id: testPharmacieId }, JWT_SECRET, 3600);
      const res = await fetch(`${SUPABASE_URL}/functions/v1/secure-data`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY, 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ resource: 'pharmacie_info', params: {} }),
      });
      const body = await res.json();
      expect(res.ok).toBe(true);
      expect(body.data?.id).toBe(testPharmacieId);
    });

    it('un jeton vendeur signé avec un mauvais secret est rejeté', async () => {
      const token = await signToken({ role: 'vendeur', pharmacie_id: testPharmacieId }, 'mauvais-secret', 3600);
      const res = await fetch(`${SUPABASE_URL}/functions/v1/secure-data`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY, 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ resource: 'pharmacie_info', params: {} }),
      });
      expect(res.ok).toBe(false);
    });
  });

  // Phase 8 tarification (§20) — la promesse "§4 : aucune fonctionnalité
  // métier gérée par plan_has_feature()/hasFeature() ne doit être
  // contournable en appelant directement l'API REST" (voir Phase 2,
  // 20260829_phase2_feature_gating.sql) n'était vérifiée jusqu'ici que
  // manuellement. Nécessite une VRAIE session Supabase Auth (auth.uid() dans
  // la policy RLS) — pas un jeton `secure-data` maison — donc crée un compte
  // titulaire de test via l'API admin (service role).
  describe.skipIf(!canRun)('plan_has_feature() — Offres/Stories bloquées côté serveur pour un plan non éligible (Phase 2)', () => {
    let authedClient, userId, offreId;
    const TEST_TITULAIRE_EMAIL = `rls-titulaire-${Date.now()}@ordomail-test.invalid`;
    const TEST_PASSWORD = `Test${Date.now()}!Aa1`;

    beforeAll(async () => {
      const { data: created, error: createErr } = await service.auth.admin.createUser({
        email: TEST_TITULAIRE_EMAIL, password: TEST_PASSWORD, email_confirm: true,
      });
      if (createErr) throw new Error(`Création utilisateur test : ${createErr.message}`);
      userId = created.user.id;
      const { error: linkErr } = await service.from('pharmacie_users')
        .insert({ id: userId, pharmacie_id: testPharmacieId, nom: 'Titulaire test', role: 'admin' });
      if (linkErr) throw new Error(`Lien pharmacie_users : ${linkErr.message}`);

      const signInClient = createClient(SUPABASE_URL, ANON_KEY);
      const { data: session, error: signInErr } = await signInClient.auth.signInWithPassword({
        email: TEST_TITULAIRE_EMAIL, password: TEST_PASSWORD,
      });
      if (signInErr) throw new Error(`Connexion test : ${signInErr.message}`);
      authedClient = createClient(SUPABASE_URL, ANON_KEY, {
        global: { headers: { Authorization: `Bearer ${session.session.access_token}` } },
      });
    });

    afterAll(async () => {
      if (offreId) await service.from('offres_stories').delete().eq('id', offreId);
      if (userId) {
        await service.from('pharmacie_users').delete().eq('id', userId);
        await service.auth.admin.deleteUser(userId).catch(() => {});
      }
    });

    it('plan Essentiel (starter, feature_offres_stories=false) : INSERT direct refusé par RLS', async () => {
      await service.from('pharmacies').update({ plan: 'starter' }).eq('id', testPharmacieId);
      const { error } = await authedClient.from('offres_stories').insert({
        pharmacie_id: testPharmacieId, type: 'promo', titre: '__RLS_TEST_OFFRE__', description: 'x', actif: true,
      });
      expect(error).not.toBeNull();
      expect(error.code).toBe('42501'); // row-level security policy violation
    });

    it('plan Fluidité (standard, feature_offres_stories=true) : INSERT direct accepté', async () => {
      await service.from('pharmacies').update({ plan: 'standard' }).eq('id', testPharmacieId);
      const { data, error } = await authedClient.from('offres_stories').insert({
        pharmacie_id: testPharmacieId, type: 'promo', titre: '__RLS_TEST_OFFRE__', description: 'x', actif: true,
      }).select('id').single();
      expect(error).toBeNull();
      offreId = data?.id;
    });

    it("un downgrade ultérieur ne supprime pas rétroactivement l'offre déjà créée (pas de perte immédiate, §13)", async () => {
      await service.from('pharmacies').update({ plan: 'starter' }).eq('id', testPharmacieId);
      const { data } = await service.from('offres_stories').select('id').eq('id', offreId);
      expect(data).toHaveLength(1);
    });
  });

  // Phase 8 tarification (§20) — la réservation de place promo (§8 : "un slot
  // ne doit être compté qu'après confirmation de paiement, jamais avant, et
  // jamais deux fois pour la dernière place") repose entièrement sur
  // claim_promotion_slot() (UPDATE ... WHERE slots_used < max_pharmacies
  // RETURNING) pour être atomique sous accès concurrent — vérifié une fois
  // manuellement en Phase 4, jamais figé en test automatisé jusqu'ici.
  describe.skipIf(!canRun)('claim_promotion_slot() — réservation atomique sous accès concurrent (Phase 4, §8)', () => {
    let promoId;

    beforeAll(async () => {
      const { data, error } = await service.from('promotions').insert({
        nom: '__RLS_TEST_PROMO__', actif: true, plans: ['starter'],
        prix_promo_monthly: { starter: 29 }, prix_promo_annual: {},
        duree_garantie_mois: 24, max_pharmacies: 1, slots_used: 0,
      }).select('id').single();
      if (error) throw new Error(`Fixture promotion : ${error.message}`);
      promoId = data.id;
    });

    afterAll(async () => {
      if (promoId) await service.from('promotions').delete().eq('id', promoId);
    });

    it('deux réservations simultanées sur la dernière place : une seule réussit', async () => {
      const [r1, r2] = await Promise.all([
        service.rpc('claim_promotion_slot', { p_promotion_id: promoId }),
        service.rpc('claim_promotion_slot', { p_promotion_id: promoId }),
      ]);
      const results = [r1.data, r2.data].sort();
      expect(results).toEqual([false, true]);

      const { data: promo } = await service.from('promotions').select('slots_used').eq('id', promoId).single();
      expect(promo.slots_used).toBe(1); // jamais 2 : pas de double-décompte
    });

    it('une 3e tentative après épuisement est refusée', async () => {
      const { data } = await service.rpc('claim_promotion_slot', { p_promotion_id: promoId });
      expect(data).toBe(false);
    });
  });

  // Phase 8 tarification (§20) — isolation cross-pharmacie : change-plan
  // vérifiait jusqu'ici (Phase 3, @phase3 24/07/2026) que l'appelant est bien
  // titulaire de la pharmacie CIBLÉE, pas seulement authentifié — jamais
  // couvert par un test automatisé.
  describe.skipIf(!canRun)('change-plan — isolation cross-pharmacie (Phase 3)', () => {
    let otherPharmacieId, authedClient, userId;
    const TEST_EMAIL_B = `rls-titulaire-b-${Date.now()}@ordomail-test.invalid`;
    const TEST_PASSWORD_B = `Test${Date.now()}!Bb2`;

    beforeAll(async () => {
      const { data: ph, error: phErr } = await service.from('pharmacies')
        .insert({ nom: '__RLS_TEST_B__', email: TEST_EMAIL_B }).select('id').single();
      if (phErr) throw new Error(`Fixture pharmacie B : ${phErr.message}`);
      otherPharmacieId = ph.id;

      const { data: created, error: createErr } = await service.auth.admin.createUser({
        email: TEST_EMAIL_B, password: TEST_PASSWORD_B, email_confirm: true,
      });
      if (createErr) throw new Error(`Création utilisateur test B : ${createErr.message}`);
      userId = created.user.id;
      await service.from('pharmacie_users').insert({ id: userId, pharmacie_id: otherPharmacieId, nom: 'Titulaire B', role: 'admin' });

      const signInClient = createClient(SUPABASE_URL, ANON_KEY);
      const { data: session, error: signInErr } = await signInClient.auth.signInWithPassword({
        email: TEST_EMAIL_B, password: TEST_PASSWORD_B,
      });
      if (signInErr) throw new Error(`Connexion test B : ${signInErr.message}`);
      authedClient = session.session.access_token;
    });

    afterAll(async () => {
      if (userId) {
        await service.from('pharmacie_users').delete().eq('id', userId);
        await service.auth.admin.deleteUser(userId).catch(() => {});
      }
      if (otherPharmacieId) await service.from('pharmacies').delete().eq('id', otherPharmacieId);
    });

    it("le titulaire de la pharmacie B ne peut pas changer le plan de la pharmacie A (403)", async () => {
      const res = await fetch(`${SUPABASE_URL}/functions/v1/change-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': ANON_KEY, 'Authorization': `Bearer ${authedClient}` },
        body: JSON.stringify({ pharmacieId: testPharmacieId, newPlan: 'pro' }),
      });
      expect(res.status).toBe(403);
    });
  });
});
