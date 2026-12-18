// OrdoMail — Edge Function secure-data-admin
// @isolation-pannes 13/08/2026
//
// Extraite de secure-data : cette fonction ne sert QUE le backoffice OrdoMail
// Business (gestion des pharmacies clientes, pricing, stories, monitoring,
// rétention RGPD, recherche/suppression droit à l'oubli). secure-data garde
// les ressources scopées à une pharmacie (vendeur/titulaire) — le flux métier
// critique (ordonnances, impression) ne partage plus de fichier ni de
// déploiement avec l'admin : un bug ou un déploiement raté ici n'affecte
// jamais le dashboard pharmacie.
//
// Même modèle d'appelant que secure-data (voir _shared/resolveCaller.ts) —
// toutes les ressources d'ici exigent isAdmin === true.
//
// Nécessite le secret de fonction ORDOMAIL_JWT_SECRET (le même que verify-pin,
// verify-admin et secure-data).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@14.0.0";
import { resolveCaller } from "../_shared/resolveCaller.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { validateFile } from "../_shared/upload-validation.ts";
import { trimExcessPostes } from "../_shared/trimPostes.ts";
import { runPurge, runRappelsPurge } from "../_shared/purgeLogic.ts";
import { getSmsConsommation } from "../_shared/smsQuota.ts";
import { safeErrorMessage } from "../_shared/errors.ts";
import { reportAlert } from "../_shared/alert.ts";
import { CLES_FONCTIONNALITES } from "../_shared/featureRegistry.ts";
import { revokeToken } from "../_shared/tokenRevocation.ts";
import { calculerNouvelleFinEssai } from "../_shared/essaiLogic.ts";
import { sendTransactionalEmail, wrapCustomerEmail } from "../_shared/email.ts";

// Fréquences proposées dans l'onglet Purge du backoffice — whitelist plutôt
// que d'accepter une expression cron arbitraire depuis le frontend.
const PURGE_SCHEDULES: Record<string, string> = {
  hourly:   "0 * * * *",
  every6h:  "0 */6 * * *",
  every12h: "0 */12 * * *",
  daily:    "0 3 * * *",
  weekly:   "0 3 * * 0",
};
const PURGE_JOB_NAME = "purge-ordonnances-nightly";

Deno.serve(async (req) => {
  const CORS = corsHeaders(req, {
    "Access-Control-Allow-Headers": "content-type, authorization, x-client-info, apikey",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  });
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: CORS });
  }

  try {
    const authHeader = req.headers.get("authorization") || "";
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    const { resource, params } = await req.json();

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const jwtSecret   = Deno.env.get("ORDOMAIL_JWT_SECRET")!;
    const sb = createClient(supabaseUrl, serviceKey);

    const { isAdmin, jti: callerJti, exp: callerExp } = await resolveCaller(bearer, jwtSecret, sb);
    if (!isAdmin) {
      return new Response(JSON.stringify({ error: "Réservé aux administrateurs OrdoMail" }),
        { status: 403, headers: CORS });
    }

    // Révocation serveur à la déconnexion (13/10/2026, audit sécurité) — avant
    // ce correctif, le bouton "Déconnexion" n'effaçait le jeton que côté
    // navigateur (sessionStorage) ; il restait valide jusqu'à expiration (4h).
    if (resource === "admin_logout") {
      await revokeToken(sb, callerJti, callerExp);
      return new Response(JSON.stringify({ data: { success: true } }), { headers: CORS });
    }

    // ── Router par ressource ─────────────────────────────────────────────────
    if (resource === "admin_pharmacies") {
      // Colonnes volontairement limitées : jamais smtp_pass_enc ni autres secrets internes,
      // et surtout jamais les PIN/pin_hash des postes (l'ancien .select("*, postes(*)") côté
      // client renvoyait les PIN de vente en clair à quiconque savait appeler l'API anon).
      const { data: pharmacies, error: phErr } = await sb
        .from("pharmacies")
        .select("id, nom, email, adresse, plan, plan_status, created_at, stripe_customer_id, stripe_subscription_id, trial_ends_at, compte_test, pin_mode, pin_unique_hash, feature_overrides, pharmacie_postes(id, actif, pin_hash), pharmacie_users(nom, role)")
        .order("created_at", { ascending: false });
      if (phErr) throw new Error(phErr.message);

      const now30 = new Date(Date.now() - 30 * 86400000).toISOString();
      const now7  = new Date(Date.now() - 7 * 86400000).toISOString();
      const now24 = new Date(Date.now() - 86400000).toISOString();

      const enriched = await Promise.all((pharmacies || []).map(async (ph: any) => {
        const [
          { count: total },
          { count: mois },
          { count: semaine },
          { count: attente },
          { data: canaux },
          { data: offres },
        ] = await Promise.all([
          sb.from("ordonnances").select("*", { count: "exact", head: true }).eq("pharmacie_id", ph.id),
          sb.from("ordonnances").select("*", { count: "exact", head: true }).eq("pharmacie_id", ph.id).gte("received_at", now30),
          sb.from("ordonnances").select("*", { count: "exact", head: true }).eq("pharmacie_id", ph.id).gte("received_at", now7),
          sb.from("ordonnances").select("*", { count: "exact", head: true }).eq("pharmacie_id", ph.id).eq("status", "nouveau").lte("received_at", now24),
          sb.from("ordonnances").select("source").eq("pharmacie_id", ph.id).gte("received_at", now30),
          sb.from("offres_stories").select("id", { count: "exact", head: true }).eq("pharmacie_id", ph.id).eq("actif", true),
        ]);

        const totalCanaux    = canaux?.length || 0;
        const qrCount        = canaux?.filter((o: any) => o.source === "qrcode").length || 0;
        const emailCount     = canaux?.filter((o: any) => o.source === "email").length || 0;
        const canalQrPct     = totalCanaux ? Math.round(qrCount / totalCanaux * 100) : 0;
        const canalEmailPct  = totalCanaux ? Math.round(emailCount / totalCanaux * 100) : 0;
        const postes         = ph.pharmacie_postes || [];
        // Mode PIN unique (20260906_pin_unique.sql) — le PIN n'est pas stocké
        // par poste mais sur la pharmacie (pin_unique_hash) ; ignorer ce mode
        // ici faisait croire à "aucun PIN configuré" pour ces pharmacies,
        // alors qu'un PIN valide y est bien défini et utilisé.
        const pinUniqueConfigure = ph.pin_mode === "unique" && !!ph.pin_unique_hash;
        const pinsConfigures = ph.pin_mode === "unique"
          ? (pinUniqueConfigure ? 1 : 0)
          : postes.filter((p: any) => p.pin_hash).length;

        const score = Math.min(100, Math.round(
          (mois || 0) * 0.4 + (semaine || 0) * 2 + canalQrPct * 0.2 +
          (ph.pin_mode === "unique"
            ? (pinUniqueConfigure ? postes.filter((p: any) => p.actif).length * 5 : 0)
            : postes.filter((p: any) => p.actif && p.pin_hash).length * 5)
        ));

        // On ne renvoie jamais pharmacie_postes ni pin_unique_hash bruts —
        // seulement les agrégats. pharmacie_users réduit au nom du titulaire
        // (role admin), pas le tableau brut.
        const { pharmacie_postes, pharmacie_users, pin_unique_hash, ...phSafe } = ph;
        const titulaire = (pharmacie_users || []).find((u: any) => u.role === "admin")?.nom || null;
        return {
          ...phSafe,
          titulaire,
          postesActifs: postes.filter((p: any) => p.actif).length,
          postesTotal: postes.length,
          ordos_total: total || 0,
          ordos_mois: mois || 0,
          ordos_semaine: semaine || 0,
          ordos_attente: attente || 0,
          canal_qr_pct: canalQrPct,
          canal_email_pct: canalEmailPct,
          offres_actives: offres?.length || 0,
          pins_configures: pinsConfigures,
          score_activite: score,
          taux_traitement: total ? Math.round(((total - (attente || 0)) / total) * 100) : 0,
        };
      }));

      return new Response(JSON.stringify({ data: enriched }), { headers: CORS });
    }

    // Fonctionnalités réglables par pharmacie (06/10/2026) — voir
    // _shared/featureRegistry.ts. `cle` est toujours vérifiée contre le
    // catalogue : jamais de clé arbitraire écrite dans feature_overrides.
    if (resource === "admin_set_feature_pharmacie") {
      const { pharmacieId, cle, valeur } = params || {};
      if (!pharmacieId || typeof pharmacieId !== "string") {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      if (!CLES_FONCTIONNALITES.includes(cle)) {
        return new Response(JSON.stringify({ error: "Fonctionnalité inconnue" }), { status: 400, headers: CORS });
      }
      if (typeof valeur !== "boolean") {
        return new Response(JSON.stringify({ error: "valeur doit être un booléen" }), { status: 400, headers: CORS });
      }
      const { data: ph } = await sb.from("pharmacies").select("feature_overrides").eq("id", pharmacieId).maybeSingle();
      if (!ph) {
        return new Response(JSON.stringify({ error: "Pharmacie introuvable" }), { status: 404, headers: CORS });
      }
      const prochain = { ...(ph.feature_overrides || {}), [cle]: valeur };
      const { error: updErr } = await sb.from("pharmacies").update({ feature_overrides: prochain }).eq("id", pharmacieId);
      if (updErr) throw new Error(updErr.message);
      return new Response(JSON.stringify({ data: { feature_overrides: prochain } }), { headers: CORS });
    }

    // Statistiques d'usage jour/semaine/mois d'UNE pharmacie (22/09/2026) —
    // volontairement séparé de admin_pharmacies : demande titulaire que ces
    // informations ne soient chargées qu'au clic sur une pharmacie, pas pour
    // toute la liste à chaque chargement de l'onglet Clients (déjà 6 requêtes
    // par pharmacie rien que pour la liste — inutile d'en ajouter 3 de plus
    // par pharmacie alors que l'admin n'en consulte qu'une à la fois).
    if (resource === "admin_pharmacie_usage") {
      const { pharmacieId } = params || {};
      if (!pharmacieId) {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      const now30 = new Date(Date.now() - 30 * 86400000).toISOString();
      const now7  = new Date(Date.now() - 7 * 86400000).toISOString();
      // "Jour" = jour calendaire (minuit → maintenant), comme le badge de
      // notification du dashboard pharmacie (Dashboard.jsx) — pas un glissant
      // 24h. "Semaine"/"mois" restent des fenêtres glissantes 7j/30j, comme
      // ordos_semaine/ordos_mois dans admin_pharmacies.
      const startOfToday = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();

      const [{ count: ordosJour }, { data: scans }, { data: connexions }] = await Promise.all([
        sb.from("ordonnances").select("*", { count: "exact", head: true }).eq("pharmacie_id", pharmacieId).gte("received_at", startOfToday),
        sb.from("qr_scans").select("scanned_at").eq("pharmacie_id", pharmacieId).gte("scanned_at", now30),
        sb.from("audit_logs").select("user_role, created_at").eq("pharmacie_id", pharmacieId).eq("action", "login").gte("created_at", now30),
      ]);

      const bucket = (rows: any[], dateField: string) => ({
        jour: rows.filter((r) => r[dateField] >= startOfToday).length,
        semaine: rows.filter((r) => r[dateField] >= now7).length,
        mois: rows.length, // déjà filtré à J-30 dans la requête
      });
      const scansBucket = bucket(scans || [], "scanned_at");
      const loginsEmail = bucket((connexions || []).filter((c: any) => c.user_role === "admin"), "created_at");
      const loginsPin   = bucket((connexions || []).filter((c: any) => c.user_role === "vendeur"), "created_at");

      return new Response(JSON.stringify({ data: {
        ordos_jour: ordosJour || 0,
        scans_jour: scansBucket.jour, scans_semaine: scansBucket.semaine, scans_mois: scansBucket.mois,
        connexions_email_jour: loginsEmail.jour, connexions_email_semaine: loginsEmail.semaine, connexions_email_mois: loginsEmail.mois,
        connexions_pin_jour: loginsPin.jour, connexions_pin_semaine: loginsPin.semaine, connexions_pin_mois: loginsPin.mois,
      } }), { headers: CORS });
    }

    if (resource === "admin_pricing") {
      const { data, error } = await sb.from("pricing_plans").select("*").order("sort_order", { ascending: true });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_update_pricing") {
      const { plans } = params || {};
      if (!Array.isArray(plans) || !plans.length) {
        return new Response(JSON.stringify({ error: "plans requis (tableau)" }),
          { status: 400, headers: CORS });
      }
      const rows = plans.map((p: any, i: number) => ({
        id: p.id,
        label: p.label,
        icon: p.icon,
        color: p.color,
        price: Number(p.price) || 0,
        price_annual: Number(p.priceAnnual) || 0,
        max_postes: Number(p.maxPostes) || 0,
        max_ordos: Number(p.maxOrdos) || 0,
        feature_offres_stories: !!p.offresStories,
        feature_sonnette: !!p.sonnette,
        feature_rappels: !!p.rappels,
        sort_order: i,
        updated_at: new Date().toISOString(),
      }));
      const { error } = await sb.from("pricing_plans").upsert(rows, { onConflict: "id" });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // @fix 29/08/2026 (Phase 3 tarification) — remplace l'ancien réglage
    // unique global (kit_materiel_settings) par une règle par (plan,
    // intervalle de facturation) — voir kit_materiel_rules, §17 du brief.
    if (resource === "admin_kit_materiel_rules") {
      const { data, error } = await sb.from("kit_materiel_rules")
        .select("plan_id, billing_interval, label, contenu, prix, offert");
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_update_kit_materiel_rules") {
      const { rules } = params || {};
      if (!Array.isArray(rules) || !rules.length) {
        return new Response(JSON.stringify({ error: "rules requis (tableau)" }),
          { status: 400, headers: CORS });
      }
      const rows = rules.map((r: any) => ({
        plan_id: r.planId,
        billing_interval: r.billingInterval,
        label: r.label || "Kit matériel",
        contenu: r.contenu || null,
        prix: Number(r.prix) || 0,
        offert: !!r.offert,
        updated_at: new Date().toISOString(),
      }));
      const { error } = await sb.from("kit_materiel_rules").upsert(rows, { onConflict: "plan_id,billing_interval" });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // Phase 4 tarification (§6-9, §18) — promotions configurables ("Founding
    // Pharmacies" est la première instance, pas un cas codé en dur).
    if (resource === "admin_promotions_list") {
      const { data, error } = await sb.from("promotions").select("*").order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_promotions_redemptions") {
      const { promotionId } = params || {};
      if (!promotionId) return new Response(JSON.stringify({ error: "promotionId requis" }), { status: 400, headers: CORS });
      const { data, error } = await sb.from("promotion_redemptions")
        .select("id, pharmacie_id, plan_id, billing_interval, prix_garanti, garanti_jusqua, created_at, pharmacies(nom, email)")
        .eq("promotion_id", promotionId)
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_promotions_save") {
      const p = params || {};
      if (!p.nom || !Array.isArray(p.plans) || !p.plans.length) {
        return new Response(JSON.stringify({ error: "nom et plans requis" }), { status: 400, headers: CORS });
      }
      const row = {
        id: p.id || undefined,
        nom: p.nom,
        actif: !!p.actif,
        plans: p.plans,
        prix_promo_monthly: p.prixPromoMonthly || {},
        prix_promo_annual: p.prixPromoAnnual || {},
        duree_garantie_mois: Number(p.dureeGarantieMois) || 24,
        max_pharmacies: p.maxPharmacies != null && p.maxPharmacies !== "" ? Number(p.maxPharmacies) : null,
        date_debut: p.dateDebut || null,
        date_fin: p.dateFin || null,
        updated_at: new Date().toISOString(),
      };
      const { data: promo, error } = await sb.from("promotions").upsert(row).select().single();
      if (error) throw new Error(error.message);

      // Synchronise les Price Stripe pour chaque (plan, intervalle) où un prix
      // promo est défini — un Price déjà créé n'est jamais modifié (montant
      // Stripe immuable) : seul un prix encore absent en déclenche un nouveau.
      // Changer un prix promo après coup nécessite donc de le confirmer
      // explicitement (voir "forceRecreatePrices"), pour ne jamais faire
      // dériver silencieusement le prix payé par des clients déjà inscrits
      // sur l'ancien montant.
      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { apiVersion: "2023-10-16" });
      const { data: existingPrices } = await sb.from("promotion_stripe_prices").select("*").eq("promotion_id", promo.id);
      const existingMap = new Map((existingPrices || []).map((r: any) => [`${r.plan_id}_${r.billing_interval}`, r.stripe_price_id]));

      let product: Stripe.Product | null = null;
      for (const planId of p.plans) {
        const monthlyAmount = Number(row.prix_promo_monthly[planId]) || 0;
        const annualAmount = Number(row.prix_promo_annual[planId]) || 0;
        for (const [billing, amount, interval] of [["monthly", monthlyAmount, "month"], ["annual", annualAmount, "year"]] as const) {
          if (!amount || existingMap.has(`${planId}_${billing}`)) continue;
          if (!product) {
            product = await stripe.products.create({ name: `OrdoMail — ${p.nom}` });
          }
          const newPrice = await stripe.prices.create({ product: product.id, unit_amount: Math.round(amount * 100), currency: "eur", recurring: { interval } });
          await sb.from("promotion_stripe_prices").upsert({ promotion_id: promo.id, plan_id: planId, billing_interval: billing, stripe_price_id: newPrice.id });
        }
      }

      return new Response(JSON.stringify({ success: true, data: promo }), { headers: CORS });
    }

    // Phase 7 tarification (§18) — file d'expédition du kit matériel,
    // alimentée par stripe-webhook (checkout.session.completed) dès qu'un
    // paiement de kit est confirmé.
    if (resource === "admin_kit_commandes_list") {
      const { data, error } = await sb.from("kit_commandes")
        .select("id, pharmacie_id, label, prix_paye, expedie, expedie_at, created_at, pharmacies(nom, adresse, email)")
        .order("expedie", { ascending: true })
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_kit_commandes_marquer_expedie") {
      const { id, expedie } = params || {};
      if (!id) return new Response(JSON.stringify({ error: "id requis" }), { status: 400, headers: CORS });
      const { error } = await sb.from("kit_commandes")
        .update({ expedie: !!expedie, expedie_at: expedie ? new Date().toISOString() : null })
        .eq("id", id);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    if (resource === "admin_stories") {
      const { data, error } = await sb.from("stories_content").select("*").order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_stories_write") {
      const { action, id, payload } = params || {};
      if (action === "create") {
        if (!payload) return new Response(JSON.stringify({ error: "payload requis" }), { status: 400, headers: CORS });
        const { data, error } = await sb.from("stories_content").insert(payload).select().single();
        if (error) throw new Error(error.message);
        return new Response(JSON.stringify({ data }), { headers: CORS });
      }
      if (action === "update") {
        if (!id || !payload) return new Response(JSON.stringify({ error: "id et payload requis" }), { status: 400, headers: CORS });
        const { error } = await sb.from("stories_content").update(payload).eq("id", id);
        if (error) throw new Error(error.message);
        return new Response(JSON.stringify({ success: true }), { headers: CORS });
      }
      if (action === "delete") {
        if (!id) return new Response(JSON.stringify({ error: "id requis" }), { status: 400, headers: CORS });
        const { error } = await sb.from("stories_content").delete().eq("id", id);
        if (error) throw new Error(error.message);
        return new Response(JSON.stringify({ success: true }), { headers: CORS });
      }
      return new Response(JSON.stringify({ error: `action inconnue: ${action}` }), { status: 400, headers: CORS });
    }

    // Illustration d'une story santé — bucket public "story-images" (voir
    // migrations/20260825_stories_offres_images.sql) : contenu éditorial déjà
    // visible de tout patient, pas une donnée de santé comme ordonnances-files,
    // donc URL publique directe plutôt qu'une URL signée à renouveler.
    if (resource === "admin_stories_upload_image") {
      const { fileName, fileType, fileBase64 } = params || {};
      if (!fileName || !fileType || !fileBase64) {
        return new Response(JSON.stringify({ error: "fileName, fileType et fileBase64 requis" }),
          { status: 400, headers: CORS });
      }
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(fileBase64), (c) => c.charCodeAt(0));
      } catch (_e) {
        return new Response(JSON.stringify({ error: "Fichier illisible (base64 invalide)" }), { status: 400, headers: CORS });
      }
      const check = validateFile({ name: fileName, type: fileType, size: bytes.length }, bytes);
      if (!check.ok) {
        return new Response(JSON.stringify({ error: check.error }), { status: 400, headers: CORS });
      }
      const ext  = fileName.split(".").pop()?.toLowerCase() || "jpg";
      const path = `stories/${crypto.randomUUID()}.${ext}`;
      const { error: upErr } = await sb.storage.from("story-images").upload(path, bytes, { contentType: fileType, upsert: false });
      if (upErr) throw new Error(upErr.message);
      const { data: pub } = sb.storage.from("story-images").getPublicUrl(path);
      return new Response(JSON.stringify({ url: pub.publicUrl }), { headers: CORS });
    }

    if (resource === "admin_update_plan") {
      const { pharmacieId: targetPharmacieId, plan } = params || {};
      if (!targetPharmacieId || !plan) {
        return new Response(JSON.stringify({ error: "pharmacieId et plan requis" }),
          { status: 400, headers: CORS });
      }
      // Liste blanche (13/10/2026, audit sécurité) — contre la table plutôt
      // qu'une liste figée dans le code : les plans sont éditables depuis le
      // backoffice (onglet Tarifs, voir pricing_plans), une liste figée ici
      // se serait désynchronisée au premier plan ajouté/retiré. Avant ce
      // correctif, n'importe quelle chaîne était acceptée et écrite telle
      // quelle sur la pharmacie, avec un effet de bord en cascade sur
      // planHasFeature/getPlanLimit (plan introuvable → valeurs par défaut
      // silencieuses) plutôt qu'une erreur explicite.
      const { data: planValide } = await sb.from("pricing_plans").select("id").eq("id", plan).maybeSingle();
      if (!planValide) {
        return new Response(JSON.stringify({ error: `Plan inconnu : ${plan}` }), { status: 400, headers: CORS });
      }
      const { error } = await sb.from("pharmacies").update({ plan }).eq("id", targetPharmacieId);
      if (error) throw new Error(error.message);
      await trimExcessPostes(sb, targetPharmacieId, plan);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // Prolonger l'essai gratuit d'UNE pharmacie (10/11/2026, demande du
    // responsable : offrir un 2ᵉ mois à un client précis). L'essai est porté
    // par l'abonnement Stripe : on repousse son `trial_end` (le premier
    // prélèvement suit), puis on aligne trial_ends_at, qui ne sert qu'à
    // l'affichage du backoffice. Règles de calcul et bornes : _shared/essaiLogic.ts.
    //
    // Refusé dans trois cas, avec un message clair plutôt qu'un échec Stripe
    // obscur : pas encore d'abonnement (la carte n'est pas enregistrée, rien à
    // prolonger), essai déjà terminé (le client a été prélevé : un cadeau
    // passe alors par un avoir Stripe), nombre de jours hors bornes.
    // Tracé dans `alerts` (severity info : jamais de notification poussée) —
    // une action qui repousse un encaissement doit laisser une trace.
    if (resource === "admin_prolonger_essai") {
      const { pharmacieId: cible, jours, notifier } = params || {};
      if (!cible) {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      const { data: ph } = await sb.from("pharmacies")
        .select("id, nom, email, stripe_subscription_id")
        .eq("id", cible).maybeSingle();
      if (!ph) {
        return new Response(JSON.stringify({ error: "Pharmacie introuvable" }), { status: 404, headers: CORS });
      }
      if (!ph.stripe_subscription_id) {
        return new Response(JSON.stringify({ error: "Cette pharmacie n'a pas encore d'abonnement (carte non enregistrée) : il n'y a pas d'essai à prolonger. Réessayez après son inscription au paiement." }),
          { status: 409, headers: CORS });
      }
      const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { apiVersion: "2023-10-16" });
      const sub = await stripe.subscriptions.retrieve(ph.stripe_subscription_id);
      if (sub.status !== "trialing") {
        return new Response(JSON.stringify({ error: `L'essai est terminé (statut de l'abonnement : ${sub.status}). Pour offrir du temps gratuit maintenant, créez un avoir depuis le tableau de bord Stripe.` }),
          { status: 409, headers: CORS });
      }
      const calcul = calculerNouvelleFinEssai(sub.trial_end, jours, Math.floor(Date.now() / 1000));
      if (!calcul.ok) {
        return new Response(JSON.stringify({ error: calcul.error }), { status: 400, headers: CORS });
      }
      // proration_behavior "none" : repousser la date du premier prélèvement ne
      // doit générer ni facture ni crédit intermédiaire.
      await stripe.subscriptions.update(sub.id, { trial_end: calcul.nouvelleFinSec, proration_behavior: "none" });

      const nouvelleFinIso = new Date(calcul.nouvelleFinSec * 1000).toISOString();
      const ancienneFinIso = sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
      const { error: majErr } = await sb.from("pharmacies").update({ trial_ends_at: nouvelleFinIso }).eq("id", ph.id);
      if (majErr) console.error("[admin_prolonger_essai] trial_ends_at non mis à jour :", majErr.message);

      const dateFr = new Date(calcul.nouvelleFinSec * 1000).toLocaleDateString("fr-FR");
      await reportAlert(sb, {
        source: "secure-data-admin", severity: "info",
        message: `Essai prolongé de ${Number(jours)} jours — ${ph.nom || ph.id} (premier prélèvement le ${dateFr})`,
        meta: { pharmacieId: ph.id, jours: Number(jours), ancienneFin: ancienneFinIso, nouvelleFin: nouvelleFinIso },
      });

      // Email au client, à la demande de l'administrateur (case à cocher) —
      // best-effort : un échec d'envoi ne défait pas la prolongation, déjà faite.
      let emailEnvoye = false;
      if (notifier && ph.email) {
        try {
          const { html, text } = wrapCustomerEmail(
            `<p>Bonne nouvelle : votre période d'essai gratuit OrdoMail est <strong>prolongée de ${Number(jours)} jours</strong>.</p><p>Votre premier prélèvement aura lieu le <strong>${dateFr}</strong>. Rien à faire de votre côté.</p>`,
            `Bonne nouvelle : votre période d'essai gratuit OrdoMail est prolongée de ${Number(jours)} jours.\n\nVotre premier prélèvement aura lieu le ${dateFr}. Rien à faire de votre côté.`,
          );
          const r = await sendTransactionalEmail(ph.email, "Votre essai gratuit OrdoMail est prolongé", html, text);
          emailEnvoye = !!r.success;
        } catch (e) {
          console.error("[admin_prolonger_essai] email non envoyé :", (e as Error).message);
        }
      }
      return new Response(JSON.stringify({ data: { success: true, trialEndsAt: nouvelleFinIso, emailEnvoye } }), { headers: CORS });
    }

    if (resource === "admin_alerts") {
      // Panneau Monitoring backoffice — voir _shared/alert.ts pour qui écrit ici.
      let q = sb.from("alerts").select("*");
      if (!params?.includeResolved) q = q.eq("resolved", false);
      q = q.order("created_at", { ascending: false }).limit(params?.limit || 200);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_alerts_resolve") {
      const { alertId } = params || {};
      if (!alertId) {
        return new Response(JSON.stringify({ error: "alertId requis" }),
          { status: 400, headers: CORS });
      }
      const { error } = await sb.from("alerts")
        .update({ resolved: true, resolved_at: new Date().toISOString() })
        .eq("id", alertId);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    if (resource === "admin_retention_get") {
      // rappels_retention_days (01/10/2026, audit RGPD) — champ additionnel,
      // ordonnances_retention_days garde sa place pour ne rien casser côté
      // appelants existants qui ne lisent que ce champ.
      const { data, error } = await sb.from("retention_settings")
        .select("ordonnances_retention_days, rappels_retention_days, updated_at, updated_by").eq("id", 1).maybeSingle();
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_retention_set") {
      const { days, rappelsDays, updatedBy } = params || {};
      // days/rappelsDays tous deux optionnels (01/10/2026) — `undefined` =
      // champ inchangé (PurgeAdmin.jsx a deux boutons "Enregistrer" séparés,
      // un seul des deux champs est envoyé à la fois), `null` = désactive
      // explicitement la purge pour ce champ, un nombre = nouvelle durée.
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString(), updated_by: updatedBy || null };
      // @fix 23/09/2026 (audit critique) — aucun plafond n'était imposé,
      // rien n'empêchait techniquement une valeur du type 99999 jours.
      // 3650 (10 ans) est un garde-fou technique, pas une durée validée
      // juridiquement — la durée réelle reste à confirmer avec le DPO.
      if (days !== undefined) {
        const parsed = days === null ? null : Number(days);
        if (parsed !== null && (!Number.isInteger(parsed) || parsed <= 0 || parsed > 3650)) {
          return new Response(JSON.stringify({ error: "days doit être un entier compris entre 1 et 3650 (10 ans), ou null (désactive la purge)" }),
            { status: 400, headers: CORS });
        }
        patch.ordonnances_retention_days = parsed;
      }
      if (rappelsDays !== undefined) {
        const parsedRappels = rappelsDays === null ? null : Number(rappelsDays);
        if (parsedRappels !== null && (!Number.isInteger(parsedRappels) || parsedRappels <= 0 || parsedRappels > 3650)) {
          return new Response(JSON.stringify({ error: "rappelsDays doit être un entier compris entre 1 et 3650 (10 ans), ou null (désactive la purge)" }),
            { status: 400, headers: CORS });
        }
        patch.rappels_retention_days = parsedRappels;
      }
      const { error } = await sb.from("retention_settings")
        .update(patch)
        .eq("id", 1);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // ── Purge des ordonnances : onglet dédié du backoffice (25/08/2026) ────────
    // Fréquence paramétrable (whitelist PURGE_SCHEDULES ci-dessus), déclenchement
    // manuel avec confirmation côté UI, historique lu depuis `alerts` (déjà
    // alimentée par purgeLogic.ts — admin_alerts existant, filtré côté client
    // sur source="purge-ordonnances", pas besoin d'une ressource dédiée).
    if (resource === "admin_purge_schedule_get") {
      const { data, error } = await sb.rpc("get_purge_schedule", { p_job_name: PURGE_JOB_NAME });
      if (error) throw new Error(error.message);
      const row = Array.isArray(data) ? data[0] : data;
      const presetKey = Object.entries(PURGE_SCHEDULES).find(([, expr]) => expr === row?.schedule)?.[0] || null;
      return new Response(JSON.stringify({ data: { schedule: row?.schedule || null, active: row?.active ?? null, presetKey } }), { headers: CORS });
    }

    if (resource === "admin_purge_schedule_set") {
      const { presetKey } = params || {};
      const expr = PURGE_SCHEDULES[presetKey as string];
      if (!expr) {
        return new Response(JSON.stringify({ error: `Fréquence inconnue — valeurs autorisées : ${Object.keys(PURGE_SCHEDULES).join(", ")}` }),
          { status: 400, headers: CORS });
      }
      const { error } = await sb.rpc("alter_purge_schedule", { p_job_name: PURGE_JOB_NAME, p_schedule: expr });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true, schedule: expr }), { headers: CORS });
    }

    if (resource === "admin_purge_run") {
      const result = await runPurge(sb, "backoffice-manuel");
      // Rappels de renouvellement terminés (01/10/2026, audit RGPD) — champ
      // additionnel, `data` garde exactement sa forme d'origine (lue
      // directement par PurgeAdmin.jsx) pour ne rien casser côté affichage.
      const rappelsResult = await runRappelsPurge(sb, "backoffice-manuel");
      return new Response(JSON.stringify({ data: result, rappels: rappelsResult }), { headers: CORS });
    }

    // Recherche RGPD (droits patient — art. 12-22) : localiser les ordonnances
    // d'un patient par son nom, dans la fenêtre de rétention active (purge
    // automatique — voir purge-ordonnances). Ne vérifie PAS l'identité du
    // demandeur — l'UI backoffice doit rappeler explicitement de la vérifier par
    // un autre moyen (téléphone/email) avant toute suppression.
    //
    // @conformite 25/08/2026 — bornée à retention_settings.ordonnances_retention_days
    // au lieu de chercher sans limite de date : un outil de recherche sur "tout
    // l'historique" présuppose une conservation longue, ce qui contredit
    // l'argument "courte période" (art. R.1111-8-8-I al.4 CSP) sur lequel repose
    // l'exemption d'hébergeur de données de santé — voir DEPLOIEMENT_CHECKLIST.md.
    if (resource === "admin_search_ordonnances") {
      const nom = (params?.nom || "").trim();
      if (nom.length < 2) {
        return new Response(JSON.stringify({ error: "Nom trop court (2 caractères minimum)" }),
          { status: 400, headers: CORS });
      }
      const { data: settings } = await sb.from("retention_settings")
        .select("ordonnances_retention_days, rappels_retention_days").eq("id", 1).maybeSingle();
      const days = settings?.ordonnances_retention_days;
      const rappelsDays = settings?.rappels_retention_days;

      // Échappe les caractères réservés à la syntaxe de filtre PostgREST (`,` `.`
      // `(` `)`) via son mécanisme de guillemettage documenté — sans ça, un nom
      // de recherche habilement construit pouvait injecter des clauses de
      // filtre supplémentaires dans cette requête.
      const esc = nom.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      let query = sb.from("ordonnances")
        .select("id, pharmacie_id, patient_nom, from_name, code_patient, status, received_at, pharmacies(nom)")
        .or(`patient_nom.ilike."%${esc}%",from_name.ilike."%${esc}%"`);
      if (days) query = query.gte("received_at", new Date(Date.now() - days * 86400000).toISOString());
      const { data, error } = await query.order("received_at", { ascending: false }).limit(100);
      if (error) throw new Error(error.message);
      // Rappels de renouvellement (01/10/2026, audit RGPD) — l'outil de
      // recherche DPO ne cherchait jusqu'ici que dans `ordonnances` : une
      // demande d'effacement/accès ciblée sur un patient ne trouvait jamais
      // ses données de rappel (nom/prénom/téléphone/commentaire), même
      // lisibles par le titulaire concerné. Même logique de recherche/fenêtre.
      let rappelsQuery = sb.from("rappels_ordonnance")
        .select("id, pharmacie_id, patient_nom, patient_prenom, patient_telephone, statut, created_at, pharmacies(nom)")
        .or(`patient_nom.ilike."%${esc}%",patient_prenom.ilike."%${esc}%"`);
      if (rappelsDays) rappelsQuery = rappelsQuery.gte("created_at", new Date(Date.now() - rappelsDays * 86400000).toISOString());
      const { data: rappelsData, error: rappelsErr } = await rappelsQuery.order("created_at", { ascending: false }).limit(100);
      if (rappelsErr) throw new Error(rappelsErr.message);
      return new Response(JSON.stringify({ data, retentionDays: days ?? null, rappels: rappelsData, rappelsRetentionDays: rappelsDays ?? null }), { headers: CORS });
    }

    // Export/portabilité (01/10/2026, audit RGPD — art. 15/20) — jusqu'ici,
    // seule la suppression était outillée ; aucun moyen de répondre à une
    // demande d'accès/portabilité autrement qu'en extrayant manuellement les
    // données en base. Consolide une ordonnance ou un rappel (avec son
    // historique d'événements) en JSON téléchargeable par l'admin, qui le
    // transmet ensuite au demandeur par le canal de son choix — un outil
    // manuel suffit légalement, l'obligation est de pouvoir répondre, pas
    // d'avoir un self-service patient.
    if (resource === "admin_export_patient_data") {
      const { ordoIds, rappelIds } = params || {};
      const ordos = Array.isArray(ordoIds) ? ordoIds.filter(Boolean) : [];
      const rappels = Array.isArray(rappelIds) ? rappelIds.filter(Boolean) : [];
      if (!ordos.length && !rappels.length) {
        return new Response(JSON.stringify({ error: "ordoIds ou rappelIds requis" }), { status: 400, headers: CORS });
      }
      const [ordonnancesRes, rappelsRes] = await Promise.all([
        ordos.length
          ? sb.from("ordonnances").select("id, pharmacie_id, patient_nom, from_name, code_patient, status, received_at, medecin, medicaments, fichier_url, fichier_nom, pharmacies(nom)").in("id", ordos)
          : Promise.resolve({ data: [], error: null }),
        rappels.length
          // Colonnes explicites (pas de "*") — exclut volontairement `token`,
          // qui est la clé d'accès opaque au lien patient public
          // (resolve-rappel) : un export RGPD doit restituer les données
          // personnelles, pas distribuer une clé encore active permettant
          // d'agir à la place du patient tant que le cycle n'est pas clos.
          ? sb.from("rappels_ordonnance").select("id, pharmacie_id, patient_nom, patient_prenom, patient_telephone, commentaire, consentement_sms, consentement_sms_horodatage, statut, choix_patient, mode_contact, cycle_numero, opt_out, creneau_retrait, medecin_prescripteur, specialite, date_prochaine_relance, date_dernier_sms_envoye, date_reponse_patient, date_traite, created_by, created_at, updated_at, pharmacies(nom)").in("id", rappels)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (ordonnancesRes.error) throw new Error(ordonnancesRes.error.message);
      if (rappelsRes.error) throw new Error(rappelsRes.error.message);
      let evenements: unknown[] = [];
      if (rappels.length) {
        const { data: evts, error: evtsErr } = await sb.from("rappels_evenements").select("rappel_id, type, meta, created_at").in("rappel_id", rappels).order("created_at", { ascending: true });
        if (evtsErr) throw new Error(evtsErr.message);
        evenements = evts || [];
      }
      return new Response(JSON.stringify({
        data: {
          exporte_le: new Date().toISOString(),
          ordonnances: ordonnancesRes.data || [],
          rappels: (rappelsRes.data || []).map((r: any) => ({ ...r, evenements: evenements.filter((e: any) => e.rappel_id === r.id) })),
        },
      }), { headers: CORS });
    }

    if (resource === "admin_delete_ordonnance") {
      const { ordoId } = params || {};
      if (!ordoId) {
        return new Response(JSON.stringify({ error: "ordoId requis" }),
          { status: 400, headers: CORS });
      }
      const { data: ordo, error: findErr } = await sb.from("ordonnances")
        .select("id, fichier_url").eq("id", ordoId).maybeSingle();
      if (findErr) throw new Error(findErr.message);
      if (!ordo) {
        return new Response(JSON.stringify({ error: "Ordonnance introuvable" }),
          { status: 404, headers: CORS });
      }
      if (ordo.fichier_url) {
        const { error: rmErr } = await sb.storage.from("ordonnances-files").remove([ordo.fichier_url]);
        if (rmErr) console.error("[admin_delete_ordonnance] fichier:", rmErr.message);
      }
      const { error: delErr } = await sb.from("ordonnances").delete().eq("id", ordoId);
      if (delErr) throw new Error(delErr.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // Suppression de compte pharmacie (01/10/2026, audit RGPD) — les CGU
    // (LegalPage.jsx art. 10) promettent la suppression des données patient à
    // la résiliation, sans qu'aucun outil ne l'exécute jusqu'ici. Irréversible
    // et à fort rayon d'impact : deux garde-fous avant toute suppression —
    // (1) l'abonnement Stripe doit déjà être résilié (plan_status='canceled')
    // ou n'avoir jamais existé (pharmacie de test sans stripe_customer_id),
    // jamais de résiliation Stripe déclenchée depuis cette action elle-même ;
    // (2) le nom exact de la pharmacie doit être retapé en confirmation,
    // garde-fou contre un mauvais ID copié-collé.
    //
    // Vérifié (information_schema.referential_constraints, 01/10/2026) : la
    // quasi-totalité des tables portant pharmacie_id ont déjà ON DELETE
    // CASCADE vers pharmacies (rappels_ordonnance → rappels_evenements inclus,
    // ordonnances, pharmacie_postes, audit_logs, abonnements, offres/stories,
    // métriques...) — supprimer la ligne pharmacies suffit à tout emporter.
    // Deux exceptions à traiter explicitement avant : `promotion_redemptions`
    // est en NO ACTION (bloquerait la suppression s'il reste une ligne) et
    // `pharmacie_users` est en SET NULL (orphelinerait la ligne au lieu de la
    // supprimer). `qr_codes` est aussi en SET NULL, volontairement laissé tel
    // quel — un QR pré-imprimé redevient du stock disponible, pas une donnée
    // patient à effacer. Ne touche jamais aux comptes Supabase Auth
    // eux-mêmes (hors périmètre de cette action).
    if (resource === "admin_delete_pharmacie") {
      const { pharmacieId: targetId, confirmNom } = params || {};
      if (!targetId || !confirmNom?.trim()) {
        return new Response(JSON.stringify({ error: "pharmacieId et confirmNom requis" }), { status: 400, headers: CORS });
      }
      const { data: ph, error: phErr } = await sb.from("pharmacies").select("id, nom, plan_status, stripe_customer_id").eq("id", targetId).maybeSingle();
      if (phErr) throw new Error(phErr.message);
      if (!ph) {
        return new Response(JSON.stringify({ error: "Pharmacie introuvable" }), { status: 404, headers: CORS });
      }
      if (confirmNom.trim() !== ph.nom) {
        return new Response(JSON.stringify({ error: "Le nom saisi ne correspond pas exactement au nom de la pharmacie" }), { status: 400, headers: CORS });
      }
      if (ph.stripe_customer_id && ph.plan_status !== "canceled") {
        return new Response(JSON.stringify({ error: "L'abonnement Stripe doit d'abord être résilié (plan_status actuel : " + (ph.plan_status || "inconnu") + ")" }), { status: 409, headers: CORS });
      }

      const { data: ordos } = await sb.from("ordonnances").select("fichier_url").eq("pharmacie_id", targetId);
      const paths = (ordos || []).filter((o: any) => o.fichier_url).map((o: any) => o.fichier_url as string);
      if (paths.length) {
        const { error: rmErr } = await sb.storage.from("ordonnances-files").remove(paths);
        if (rmErr) console.error("[admin_delete_pharmacie] fichiers:", rmErr.message);
      }
      // Les deux exceptions au CASCADE, à vider avant la ligne pharmacies.
      const { error: promoErr } = await sb.from("promotion_redemptions").delete().eq("pharmacie_id", targetId);
      if (promoErr) throw new Error(`promotion_redemptions: ${promoErr.message}`);
      const { error: usersErr } = await sb.from("pharmacie_users").delete().eq("pharmacie_id", targetId);
      if (usersErr) throw new Error(`pharmacie_users: ${usersErr.message}`);

      const { error: delPhErr } = await sb.from("pharmacies").delete().eq("id", targetId);
      if (delPhErr) throw new Error(delPhErr.message);

      await reportAlert(sb, {
        source: "secure-data-admin",
        severity: "info",
        message: `Compte pharmacie supprimé définitivement : ${ph.nom} (${(ordos || []).length} ordonnance(s), fichiers et données liées effacés en cascade)`,
        meta: { pharmacieId: targetId, ordonnances: (ordos || []).length },
      });
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // ── QR codes pré-imprimés (18/08/2026) ──────────────────────────────────
    // Génération de lots + association manuelle par le staff au moment de
    // l'envoi postal du goodie — voir supabase/migrations/20260818_qr_codes.sql
    // et resolve-qr-code (résolution côté patient).
    if (resource === "admin_qrcodes_generate") {
      const count = Number(params?.count) || 0;
      const batchLabel = params?.batchLabel ? String(params.batchLabel).slice(0, 200) : null;
      if (!count || count < 1 || count > 2000) {
        return new Response(JSON.stringify({ error: "count requis (1 à 2000)" }),
          { status: 400, headers: CORS });
      }
      // Alphabet sans I/O/0/1 (confusion visuelle) — même choix que register-pharmacie.
      const CODE_CHARS = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
      function randomCode(): string {
        const arr = new Uint8Array(6);
        crypto.getRandomValues(arr);
        return "QR-" + Array.from(arr, (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
      }
      function randomToken(): string {
        const arr = new Uint8Array(24);
        crypto.getRandomValues(arr);
        return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
      }
      const seenCodes = new Set<string>();
      const seenTokens = new Set<string>();
      const rows: { code: string; token: string; status: string; batch_label: string | null }[] = [];
      while (rows.length < count) {
        const code = randomCode();
        if (seenCodes.has(code)) continue;
        const token = randomToken();
        if (seenTokens.has(token)) continue;
        seenCodes.add(code); seenTokens.add(token);
        rows.push({ code, token, status: "genere", batch_label: batchLabel });
      }
      const { data, error } = await sb.from("qr_codes").insert(rows).select();
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_qrcodes_list") {
      // token inclus : cette ressource est déjà gate isAdmin (voir plus haut), le
      // visualiseur QR du backoffice (👁️ Voir) en a besoin pour reconstruire l'URL.
      let q = sb.from("qr_codes")
        .select("id, code, token, status, batch_label, created_at, assigned_at, pharmacie_id, pharmacies(nom, email)")
        .order("created_at", { ascending: false })
        .limit(500);
      if (params?.status) q = q.eq("status", params.status);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      // Recherche sur code OU nom/email de la pharmacie liée — filtrage en mémoire
      // (volume admin-only, borné à 500 lignes) plutôt qu'un OR PostgREST à travers
      // une relation, plus simple et suffisant ici.
      const search = String(params?.search || "").toLowerCase().trim();
      const filtered = search
        ? (data || []).filter((r: any) =>
            r.code?.toLowerCase().includes(search) ||
            r.pharmacies?.nom?.toLowerCase().includes(search) ||
            r.pharmacies?.email?.toLowerCase().includes(search))
        : (data || []);
      return new Response(JSON.stringify({ data: filtered }), { headers: CORS });
    }

    if (resource === "admin_qrcodes_assign") {
      const code = String(params?.code || "").trim().toUpperCase();
      const targetPharmacieId = params?.pharmacieId?.toString();
      if (!code || !targetPharmacieId) {
        return new Response(JSON.stringify({ error: "code et pharmacieId requis" }),
          { status: 400, headers: CORS });
      }
      const { data: already } = await sb
        .from("qr_codes")
        .select("id")
        .eq("pharmacie_id", targetPharmacieId)
        .eq("status", "attribue")
        .maybeSingle();
      if (already) {
        return new Response(JSON.stringify({ error: "Cette pharmacie a déjà un goodie associé" }),
          { status: 409, headers: CORS });
      }
      const { data, error } = await sb
        .from("qr_codes")
        .update({ pharmacie_id: targetPharmacieId, status: "attribue", assigned_at: new Date().toISOString() })
        .eq("code", code)
        .eq("status", "genere")
        .select()
        .maybeSingle();
      if (error) {
        // Ré-audit du 20/08/2026 : le SELECT ci-dessus (ligne ~339) et cet UPDATE
        // sont deux allers-retours séparés — une course entre deux appels
        // concurrents pour la même pharmacie pouvait passer les deux avant que
        // l'un des deux ne committe. L'index unique partiel
        // idx_qr_codes_one_attribue_per_pharmacie (migration 20260820) rend
        // cet UPDATE atomique : le perdant de la course échoue ici en 23505
        // au lieu de réussir silencieusement.
        if (error.code === "23505") {
          return new Response(JSON.stringify({ error: "Cette pharmacie a déjà un goodie associé" }),
            { status: 409, headers: CORS });
        }
        throw new Error(error.message);
      }
      if (!data) {
        return new Response(JSON.stringify({ error: "Code inconnu ou déjà attribué" }),
          { status: 404, headers: CORS });
      }
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_qrcodes_unassign") {
      // Déconnecte un code de sa pharmacie sans le supprimer — remet en stock
      // ("genere") pour ré-attribution ultérieure à un autre client (ex.
      // pharmacie qui résilie et récupère son sticker physique), contrairement
      // à admin_qrcodes_delete qui invalide le sticker de façon définitive.
      const id = params?.id?.toString();
      if (!id) {
        return new Response(JSON.stringify({ error: "id requis" }), { status: 400, headers: CORS });
      }
      const { data, error } = await sb
        .from("qr_codes")
        .update({ pharmacie_id: null, status: "genere", assigned_at: null })
        .eq("id", id)
        .eq("status", "attribue")
        .select()
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) {
        return new Response(JSON.stringify({ error: "Code introuvable ou déjà en stock" }),
          { status: 404, headers: CORS });
      }
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_qrcodes_delete") {
      const id = params?.id?.toString();
      if (!id) {
        return new Response(JSON.stringify({ error: "id requis" }), { status: 400, headers: CORS });
      }
      // Pas de garde particulière sur le statut ici : supprimer un code déjà
      // attribué est une action admin volontaire (ex. sticker envoyé par erreur,
      // décommissionné) — le front avertit explicitement dans ce cas avant
      // d'appeler cette ressource. La pharmacie concernée garde de toute façon
      // son lien ?patient=&t= habituel, indépendant de qr_codes.
      const { error } = await sb.from("qr_codes").delete().eq("id", id);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ success: true }), { headers: CORS });
    }

    // ── Métriques Rappels & SMS (05/09/2026) ─────────────────────────────────
    // Le SMS réel est encore mocké (voir _shared/rappelLogic.ts), mais son coût
    // par envoi est incontrôlé une fois activé — ce panneau donne à l'opérateur
    // une visibilité sur le volume avant qu'il ne devienne un coût réel : total
    // réseau, tendance, et le détail par pharmacie pour repérer une consommation
    // anormale AVANT la facture, pas après. rappels_evenements n'a pas de
    // pharmacie_id direct (seulement rappel_id) — jointure faite ici en mémoire
    // plutôt qu'une vue SQL, volume actuel du produit ne le justifie pas encore.
    // Suivi des cron jobs (05/10/2026) — état et dernières exécutions de chaque
    // job pg_cron, lues par la fonction admin_cron_runs (voir la migration).
    if (resource === "admin_cron_runs") {
      const limite = Math.min(Math.max(Number(params?.limit) || 20, 1), 50);
      const { data, error } = await sb.rpc("admin_cron_runs", { p_limit: limite });
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_rappels_detail") {
      const pharmacieId = params?.pharmacieId;
      if (!pharmacieId || typeof pharmacieId !== "string") {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      const { data, error } = await sb.from("rappels_ordonnance")
        .select("id, patient_prenom, patient_nom, patient_telephone, mode_contact, statut, choix_patient, cycle_numero, date_prochaine_relance, date_dernier_sms_envoye, date_reponse_patient, date_preparee, case_code, groupe_id, supprime_le, created_at, updated_at, sms_echecs_consecutifs")
        .eq("pharmacie_id", pharmacieId)
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_ordonnances_dates") {
      const pharmacieId = params?.pharmacieId;
      if (!pharmacieId || typeof pharmacieId !== "string") {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      const { data, error } = await sb.from("ordonnances")
        .select("received_at")
        .eq("pharmacie_id", pharmacieId)
        .order("received_at", { ascending: false })
        .limit(3000);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_rappels_dates") {
      const pharmacieId = params?.pharmacieId;
      if (!pharmacieId || typeof pharmacieId !== "string") {
        return new Response(JSON.stringify({ error: "pharmacieId requis" }), { status: 400, headers: CORS });
      }
      const { data, error } = await sb.from("rappels_ordonnance")
        .select("created_at")
        .eq("pharmacie_id", pharmacieId)
        .order("created_at", { ascending: false })
        .limit(3000);
      if (error) throw new Error(error.message);
      return new Response(JSON.stringify({ data }), { headers: CORS });
    }

    if (resource === "admin_rappels_metrics") {
      const now = Date.now();
      const jourStart = new Date(now); jourStart.setHours(0, 0, 0, 0);
      const since7   = new Date(now - 7   * 86400000).toISOString();
      const since30  = new Date(now - 30  * 86400000).toISOString();
      const since90  = new Date(now - 90  * 86400000).toISOString();

      const [{ data: pharmacies }, { data: rappels }, { data: evenements }] = await Promise.all([
        sb.from("pharmacies").select("id, nom, plan, couleur"),
        // @fix 26/09/2026 — choix_patient et ordonnance_id ajoutés (métriques
        // détaillées backoffice : répartition par statut/choix, adoption du
        // lien ordonnance) ; aucun coût supplémentaire, même requête.
        sb.from("rappels_ordonnance").select("id, pharmacie_id, statut, choix_patient, ordonnance_id"),
        sb.from("rappels_evenements").select("rappel_id, type, meta, created_at").gte("created_at", since90),
      ]);

      const pharmaById = new Map((pharmacies || []).map(p => [p.id, p]));
      const rappelToPharma = new Map((rappels || []).map(r => [r.id, r.pharmacie_id]));

      // Un "envoi SMS" = événement sms_envoye déclenché par le cycle automatique
      // (cron, meta.mocked true/false) — le test manuel "Envoyer (test)" passe
      // par email (meta.canal === "email_test") et n'a jamais représenté un coût
      // SMS réel : exclu explicitement, sinon un titulaire qui teste beaucoup la
      // fonctionnalité fausserait complètement l'exposition au coût.
      const isSmsReel = (e: any) => e.type === "sms_envoye" && e.meta?.canal !== "email_test";

      const parPharmacie = new Map<string, any>();
      function bucket(pharmacieId: string) {
        if (!parPharmacie.has(pharmacieId)) {
          const ph = pharmaById.get(pharmacieId);
          parPharmacie.set(pharmacieId, {
            pharmacieId, nom: ph?.nom || "(pharmacie supprimée)", plan: ph?.plan || "-", couleur: ph?.couleur || "#334155",
            rappelsActifs: 0, sms7j: 0, sms30j: 0, sms90j: 0, dernierEnvoi: null as string | null,
          });
        }
        return parPharmacie.get(pharmacieId);
      }

      for (const r of rappels || []) {
        // @fix 26/09/2026 — "prepare" (médicament préparé, en attente de
        // retrait) est un cycle toujours en cours : compte comme actif.
        // @fix 30/09/2026 — "a_appeler" (patient sans mobile, en attente que
        // le pharmacien l'appelle) est le pendant de "sms_envoye" pour ce
        // mode, tout aussi actif.
        if (r.statut === "en_attente" || r.statut === "sms_envoye" || r.statut === "a_appeler" || r.statut === "a_traiter" || r.statut === "prepare") {
          bucket(r.pharmacie_id).rappelsActifs++;
        }
      }

      let sms7j = 0, sms30j = 0, sms90j = 0, echecs90j = 0, reponses90j = 0, smsJour = 0;
      for (const e of evenements || []) {
        const pharmacieId = rappelToPharma.get(e.rappel_id);
        if (e.type === "sms_echec") echecs90j++;
        if (e.type === "reponse_patient") reponses90j++;
        if (!isSmsReel(e)) continue;
        sms90j++;
        if (e.created_at >= since30) sms30j++;
        if (e.created_at >= since7) sms7j++;
        if (new Date(e.created_at) >= jourStart) smsJour++;
        if (pharmacieId) {
          const b = bucket(pharmacieId);
          b.sms90j++;
          if (e.created_at >= since30) b.sms30j++;
          if (e.created_at >= since7) b.sms7j++;
          if (!b.dernierEnvoi || e.created_at > b.dernierEnvoi) b.dernierEnvoi = e.created_at;
        }
      }

      const tauxReponse = sms90j > 0 ? Math.round((reponses90j / sms90j) * 100) : 0;

      // @fix 26/09/2026 (métriques détaillées, demande titulaire) — répartition
      // par statut du cycle et par choix du patient, et adoption du lien
      // ordonnance (rattaché à une ordonnance précise depuis le 26/09/2026,
      // voir migration 20260926_rappels_ordonnance_link.sql). Le taux de
      // renouvellement réel se calcule sur les rappels ayant déjà reçu une
      // réponse (choix_patient non nul) — pas sur le total, qui inclut des
      // cycles encore en_attente sans réponse à ce jour.
      const parStatut = { en_attente: 0, sms_envoye: 0, a_appeler: 0, a_traiter: 0, prepare: 0, termine: 0 } as Record<string, number>;
      const parChoix = { tout_renouveler: 0, rien: 0, partiel: 0 } as Record<string, number>;
      let avecOrdonnance = 0, avecReponse = 0;
      for (const r of rappels || []) {
        if (r.statut in parStatut) parStatut[r.statut]++;
        if (r.choix_patient) { parChoix[r.choix_patient] = (parChoix[r.choix_patient] || 0) + 1; avecReponse++; }
        if (r.ordonnance_id) avecOrdonnance++;
      }
      const tauxRenouvellement = avecReponse > 0
        ? Math.round(((parChoix.tout_renouveler + parChoix.partiel) / avecReponse) * 100)
        : 0;

      return new Response(JSON.stringify({
        data: {
          global: {
            rappelsActifs: (rappels || []).filter(r => r.statut === "en_attente" || r.statut === "sms_envoye" || r.statut === "a_appeler" || r.statut === "a_traiter" || r.statut === "prepare").length,
            rappelsTotal: (rappels || []).length,
            smsJour, sms7j, sms30j, sms90j,
            echecs90j, reponses90j, tauxReponse,
            parStatut, parChoix, tauxRenouvellement,
            avecOrdonnance,
          },
          parPharmacie: Array.from(parPharmacie.values())
            .filter(p => p.rappelsActifs > 0 || p.sms90j > 0)
            .sort((a, b) => b.sms30j - a.sms30j),
        },
      }), { headers: CORS });
    }

    // Quota SMS mensuel — vue backoffice (11/09/2026, voir _shared/smsQuota.ts
    // pour la logique de calcul, partagée avec secure-data:sms_consommation
    // côté pharmacien). Limité aux pharmacies Performance : c'est le seul
    // plan avec les rappels SMS actifs, les autres n'ont jamais de quota.
    if (resource === "admin_sms_consommation") {
      const { data: pharmacies } = await sb.from("pharmacies").select("id, nom, plan").eq("plan", "pro");
      const lignes = await Promise.all((pharmacies || []).map(async (ph: { id: string; nom: string }) => ({
        pharmacieId: ph.id,
        nom: ph.nom,
        ...(await getSmsConsommation(sb, ph.id)),
      })));
      return new Response(JSON.stringify({
        data: lignes.filter(l => l.smsEnvoyesMoisCourant > 0 || l.packsAchetesMoisCourant > 0).sort((a, b) => b.smsEnvoyesMoisCourant - a.smsEnvoyesMoisCourant),
      }), { headers: CORS });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Onglet "Gestion" (15/09/2026) — pilotage comptable/fiscal/juridique/SaaS.
    // Uniquement branché côté frontend sur preview (voir GestionAdmin.jsx) —
    // ces resources restent inertes/inutilisées en production tant que la
    // migration gestion_entries n'y est pas appliquée, ce qui est volontaire.
    //
    // Principe : toute donnée affichée doit être réelle (abonnements/factures/
    // Stripe) ou explicitement saisie manuellement par l'utilisateur — jamais
    // inventée. Les obligations qui nécessitent des données absentes du système
    // (paie, actionnariat détaillé, comptabilité en partie double) sont
    // proposées comme registres à saisir manuellement ou repères réglementaires
    // génériques, jamais comme documents officiels générés automatiquement —
    // un brouillon FEC ou un PV d'AG inventé serait activement trompeur.
    // ═══════════════════════════════════════════════════════════════════════

    if (resource === "admin_gestion_dashboard") {
      // Exclut les comptes de test (18/09/2026, demande titulaire) — un compte
      // interne comme "Pharmacie TEST", souvent sur un plan payant pour tester
      // les fonctionnalités réservées, ne doit pas fausser MRR/ARR/ARPU/churn/
      // CAC ni la trésorerie collectée. abonnements/factures n'ont qu'un
      // pharmacie_id (pas le flag directement) — on récupère d'abord la liste
      // des comptes marqués, puis on filtre les deux ensembles.
      const { data: comptesTest } = await sb.from("pharmacies").select("id").eq("compte_test", true);
      const idsTest = new Set((comptesTest || []).map((p: any) => p.id));

      const [{ data: abonnementsRaw }, { data: facturesRaw }] = await Promise.all([
        sb.from("abonnements").select("pharmacie_id, status, mrr, plan, cancel_at_period_end, created_at, updated_at"),
        sb.from("factures").select("pharmacie_id, montant_ttc, tva, statut, created_at"),
      ]);
      const abonnements = (abonnementsRaw || []).filter((a: any) => !idsTest.has(a.pharmacie_id));
      const factures    = (facturesRaw || []).filter((f: any) => !idsTest.has(f.pharmacie_id));
      const actifs = (abonnements || []).filter((a: any) => a.status === "active" || a.status === "trialing");
      const mrr = actifs.reduce((s: number, a: any) => s + (a.mrr || 0), 0);
      const arr = mrr * 12;
      const arpu = actifs.length ? mrr / actifs.length : 0;

      const now = Date.now();
      const since30 = new Date(now - 30 * 86400000).toISOString();
      const actifsDebutPeriode = (abonnements || []).filter((a: any) => a.created_at < since30 && (a.status === "active" || a.status === "trialing" || a.updated_at >= since30)).length;
      const churnedCe30j = (abonnements || []).filter((a: any) => a.status === "canceled" && a.updated_at >= since30).length;
      const tauxChurnMensuel = actifsDebutPeriode > 0 ? (churnedCe30j / actifsDebutPeriode) * 100 : 0;
      // LTV ≈ ARPU / taux de churn mensuel (formule standard SaaS) — non
      // définie si le churn est nul sur la période (division par zéro) : dans
      // ce cas on ne peut pas estimer de durée de vie moyenne, on retourne null
      // plutôt qu'un chiffre arbitrairement gonflé.
      const ltv = tauxChurnMensuel > 0 ? arpu / (tauxChurnMensuel / 100) : null;

      const enCoursMois = (factures || []).filter((f: any) => f.created_at >= since30);
      const ttcCollecte30j = enCoursMois.reduce((s: number, f: any) => s + (f.montant_ttc || 0), 0);
      // Le champ `tva` de la table factures n'est pas systématiquement renseigné
      // (dépend de l'appelant qui a créé la ligne) — repli sur le calcul TTC/1,20
      // déjà utilisé ailleurs dans l'app (src/lib/plans.js:toHT) plutôt que de
      // sommer des NULL et afficher 0 € de TVA de façon trompeuse.
      const tvaCollectee30j = enCoursMois.reduce((s: number, f: any) => s + (f.tva || Math.round((f.montant_ttc || 0) - (f.montant_ttc || 0) / 1.20)), 0);

      // Solde Stripe réel (disponible + en attente) — PAS la trésorerie totale
      // de la société (comptes bancaires hors Stripe non connus du système) :
      // libellé explicitement comme tel côté frontend pour ne pas induire en erreur.
      let soldeStripeDisponible: number | null = null, soldeStripeAttente: number | null = null;
      try {
        const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, { apiVersion: "2023-10-16" });
        const balance = await stripe.balance.retrieve();
        soldeStripeDisponible = balance.available.filter((b: { currency: string }) => b.currency === "eur").reduce((s: number, b: { amount: number }) => s + b.amount, 0) / 100;
        soldeStripeAttente = balance.pending.filter((b: { currency: string }) => b.currency === "eur").reduce((s: number, b: { amount: number }) => s + b.amount, 0) / 100;
      } catch { /* balance indisponible (clé test, permissions) — non bloquant */ }

      const { data: parametres } = await sb.from("gestion_entries").select("data").eq("category", "parametre").maybeSingle();
      const params = parametres?.data || {};
      const depenseMarketingMensuelle = Number(params.depenseMarketingMensuelle) || 0;
      const nouveauxClients30j = (abonnements || []).filter((a: any) => a.created_at >= since30).length;
      // null tant qu'aucune dépense marketing n'a été saisie manuellement (onglet
      // Paramètres) — un "0 €" laisserait croire à une acquisition gratuite plutôt
      // qu'à une donnée simplement absente.
      const cac = depenseMarketingMensuelle > 0 && nouveauxClients30j > 0 ? depenseMarketingMensuelle / nouveauxClients30j : null;

      return new Response(JSON.stringify({
        data: {
          mrr: Math.round(mrr), arr: Math.round(arr), arpu: Math.round(arpu * 100) / 100,
          clientsActifs: actifs.length,
          tauxChurnMensuel: Math.round(tauxChurnMensuel * 10) / 10,
          ltv: ltv !== null ? Math.round(ltv) : null,
          cac: cac !== null ? Math.round(cac) : null,
          resiliationsProgrammees: (abonnements || []).filter((a: any) => a.cancel_at_period_end).length,
          ttcCollecte30j: Math.round(ttcCollecte30j) / 100, tvaCollectee30j: Math.round(tvaCollectee30j) / 100,
          soldeStripeDisponible, soldeStripeAttente,
          parametres: params,
        },
      }), { headers: CORS });
    }

    if (resource === "admin_gestion_set_parametre") {
      const { cle, valeur } = params || {};
      if (!cle) return new Response(JSON.stringify({ error: "cle requise" }), { status: 400, headers: CORS });
      const { data: existing } = await sb.from("gestion_entries").select("id, data").eq("category", "parametre").maybeSingle();
      const nextData = { ...(existing?.data || {}), [cle]: valeur };
      if (existing) {
        await sb.from("gestion_entries").update({ data: nextData, updated_at: new Date().toISOString() }).eq("id", existing.id);
      } else {
        await sb.from("gestion_entries").insert({ category: "parametre", data: nextData });
      }
      return new Response(JSON.stringify({ data: { success: true } }), { headers: CORS });
    }

    // Registres génériques (personnel / titres) — CRUD simple sur gestion_entries.
    if (resource === "admin_gestion_registre_list") {
      const { categorie } = params || {};
      if (!["personnel", "titres"].includes(categorie)) {
        return new Response(JSON.stringify({ error: "categorie invalide" }), { status: 400, headers: CORS });
      }
      const { data } = await sb.from("gestion_entries").select("id, data, created_at").eq("category", categorie).order("created_at", { ascending: true });
      return new Response(JSON.stringify({ data: data || [] }), { headers: CORS });
    }
    if (resource === "admin_gestion_registre_save") {
      const { categorie, id, entree } = params || {};
      if (!["personnel", "titres"].includes(categorie) || !entree) {
        return new Response(JSON.stringify({ error: "Paramètres invalides" }), { status: 400, headers: CORS });
      }
      if (id) {
        await sb.from("gestion_entries").update({ data: entree, updated_at: new Date().toISOString() }).eq("id", id).eq("category", categorie);
      } else {
        await sb.from("gestion_entries").insert({ category: categorie, data: entree });
      }
      return new Response(JSON.stringify({ data: { success: true } }), { headers: CORS });
    }
    if (resource === "admin_gestion_registre_delete") {
      const { id } = params || {};
      if (!id) return new Response(JSON.stringify({ error: "id requis" }), { status: 400, headers: CORS });
      await sb.from("gestion_entries").delete().eq("id", id);
      return new Response(JSON.stringify({ data: { success: true } }), { headers: CORS });
    }

    // Checklist de conformité — coché/annoté manuellement, les échéances
    // elles-mêmes sont des repères réglementaires génériques (frontend).
    if (resource === "admin_gestion_checklist_get") {
      const { data } = await sb.from("gestion_entries").select("data").eq("category", "checklist").maybeSingle();
      return new Response(JSON.stringify({ data: data?.data || {} }), { headers: CORS });
    }
    if (resource === "admin_gestion_checklist_set") {
      const { itemId, done, note } = params || {};
      if (!itemId) return new Response(JSON.stringify({ error: "itemId requis" }), { status: 400, headers: CORS });
      const { data: existing } = await sb.from("gestion_entries").select("id, data").eq("category", "checklist").maybeSingle();
      const nextData = { ...(existing?.data || {}), [itemId]: { done: !!done, note: note || "" } };
      if (existing) {
        await sb.from("gestion_entries").update({ data: nextData, updated_at: new Date().toISOString() }).eq("id", existing.id);
      } else {
        await sb.from("gestion_entries").insert({ category: "checklist", data: nextData });
      }
      return new Response(JSON.stringify({ data: { success: true } }), { headers: CORS });
    }

    // Export comptable — factures réelles, format CSV simple (utilisable tel
    // quel par un tableur/comptable) ET brouillon FEC (structure de champs
    // conforme à l'arrêté du 29/07/2013, généré à partir des factures réelles
    // — DEUX lignes par facture : débit client 411 / crédit produit 706+TVA
    // collectée 44571 — mais explicitement un BROUILLON : ce système ne tient
    // pas de comptabilité en partie double complète (pas de charges, pas de
    // rapprochement bancaire), donc ce fichier ne remplace pas une vraie
        // extraction depuis un logiciel comptable et doit être revu par
    // l'expert-comptable avant tout usage officiel — jamais présenté comme
    // conforme/définitif dans l'UI.
    if (resource === "admin_gestion_export_factures") {
      const { data: factures } = await sb.from("factures")
        .select("numero, montant_ttc, tva, statut, period_start, period_end, created_at, pharmacies(nom, siret)")
        .order("created_at", { ascending: true });
      return new Response(JSON.stringify({ data: factures || [] }), { headers: CORS });
    }

    return new Response(JSON.stringify({ error: `Ressource inconnue: ${resource}` }),
      { status: 400, headers: CORS });

  } catch (e) {
    return new Response(JSON.stringify({ error: safeErrorMessage(e, "secure-data-admin") }),
      { status: 500, headers: CORS });
  }
});
