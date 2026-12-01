import Link from "next/link";
import ReponseDemandeAnnulation from "@/components/ReponseDemandeAnnulation";
import { expirerReservationsNonFinalisees } from "@/lib/reservation-non-finalisee";
import { prisma } from "@/lib/prisma";
import { formatHeure, formatJour } from "@/lib/creneaux";
import { formatPrix, totalTarifs } from "@/lib/format";
import {
  changerStatutRendezVous,
  marquerAcompteRegle,
  verifierAcompteMaintenant,
  renvoyerLienAcompte,
} from "@/actions/admin";
import { supprimerListeAttente } from "@/actions/liste-attente";
import { resumePreference } from "@/lib/attente-preferences";
import { marquerAvantageUtilise } from "@/actions/avantages";
import { LIBELLE_AVANTAGE, REMISE_FILLEULE_POURCENT } from "@/lib/parrainage";
import ValidationVenue from "@/components/ValidationVenue";
import type { TypeAvantage } from "@/generated/prisma/client";
import { reglagesAcompte } from "@/lib/parametres";
import { acompteADemander } from "@/lib/acompte";
import type { Prisma } from "@/generated/prisma/client";
import { bornesMois, grilleMois, moisDemande, type EvenementJour } from "@/lib/calendrier";
import { jourParis, ouvertureActive, partiesParis } from "@/lib/creneaux";
import CalendrierMois, { MASQUES_PAR_DEFAUT } from "@/components/CalendrierMois";
import { cookies } from "next/headers";
import FormulaireRdvManuel from "@/components/FormulaireRdvManuel";
import FormulaireCreneauPerso from "@/components/FormulaireCreneauPerso";
import AnnulationAvecMessage from "@/components/AnnulationAvecMessage";
import AjusterPrestation, { type Variante } from "@/components/AjusterPrestation";
import BoutonRetablir from "@/components/BoutonRetablir";
import BoutonClasser from "@/components/BoutonClasser";
import DecalageRdv, { RetirerProposition } from "@/components/DecalageRdv";
import {
  DELAI_EXPIRATION_ACOMPTE_MS,
  faitConnaitre,
  rendezVousQuiFontConnaitre,
} from "@/lib/acompte-bornes";
import { getCreneauxDisponibles, type Creneau } from "@/lib/creneaux";

const JOUR_MS = 24 * 60 * 60 * 1000;

/**
 * Un congé par journée qu'il recouvre.
 *
 * Un événement rangé sur son seul jour de départ laisserait le reste de la
 * semaine bloquée en apparence libre — exactement l'erreur qu'un calendrier est
 * censé empêcher.
 */
function joursCouverts(
  conge: { id: string; debut: Date; fin: Date; motif: string | null },
  bornes: { debut: Date; fin: Date }
): EvenementJour[] {
  const evenements: EvenementJour[] = [];
  const depart = new Date(Math.max(conge.debut.getTime(), bornes.debut.getTime()));
  const arrivee = new Date(Math.min(conge.fin.getTime(), bornes.fin.getTime()));

  // Ancre à midi : insensible aux changements d'heure, comme partout ailleurs.
  let curseur = new Date(depart.getTime());
  const vus = new Set<string>();
  while (curseur < arrivee && vus.size < 62) {
    const cle = jourParis(curseur);
    if (!vus.has(cle)) {
      vus.add(cle);
      evenements.push({
        id: `${conge.id}-${cle}`,
        debut: curseur,
        fin: conge.fin,
        titre: conge.motif ?? "Congé",
        statut: "ANNULE",
        indisponible: true,
        // Se retire depuis l'onglet Congés : autant y mener directement, plutôt
        // que de laisser chercher où l'on annule ce qu'on vient de poser.
        lien: "/admin/conges",
      });
    }
    curseur = new Date(curseur.getTime() + JOUR_MS);
  }
  return evenements;
}

export const dynamic = "force-dynamic";

type RdvComplet = Prisma.RendezVousGetPayload<{
  include: {
    cliente: { include: { parraine: { select: { prenom: true } } } };
    inspirations: true;
    lignes: { include: { prestation: true } };
    decalages: true;
  };
}>;

type ChoixCreneau = { valeur: string; libelle: string };

// « 16:45 » : ce qu'attend un champ de type time, là où formatHeure rend
// « 16h45 », qui est fait pour être lu et non pour être saisi.
function heureChamp(date: Date): string {
  const { heure, minute } = partiesParis(date);
  return `${String(heure).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const LIBELLE_ETAT: Record<string, string> = {
  NATUREL: "ongles nus",
  POSE_ZELART: "pose Zelart",
  POSE_EXTERIEURE: "pose faite ailleurs",
};

const LIBELLE_POSE: Record<string, string> = {
  VSP: "vernis semi-permanent",
  GAINAGE: "gainage",
  GEL_X: "rallongement Gel X",
  POP_IT: "rallongement Pop-it",
  RALLONGEMENT: "Rallongement",
};

const BADGES: Record<string, { label: string; classes: string }> = {
  EN_ATTENTE: { label: "En attente", classes: "bg-amber-100 text-amber-800" },
  CONFIRME: { label: "Confirmé", classes: "bg-emerald-100 text-emerald-800" },
  ANNULE: { label: "Annulé", classes: "bg-stone-200 text-stone-600" },
  TERMINE: { label: "Terminé", classes: "bg-sky-100 text-sky-800" },
  NO_SHOW: { label: "Absente", classes: "bg-red-100 text-red-700" },
};

function BoutonStatut({
  id,
  statut,
  label,
  sansAcompte = false,
  discret = false,
}: {
  id: string;
  statut: string;
  label: string;
  sansAcompte?: boolean;
  discret?: boolean;
}) {
  return (
    <form action={changerStatutRendezVous.bind(null, id, statut, sansAcompte)}>
      <button
        type="submit"
        className={
          discret
            ? "rounded-full border border-stone-300 px-3 py-1 text-xs font-medium text-foreground/70 transition hover:bg-stone-50"
            : "rounded-full border border-pink-200 px-3 py-1 text-xs font-medium text-pink-600 transition hover:bg-pink-50"
        }
      >
        {label}
      </button>
    </form>
  );
}

type AvantageEnAttente = { id: string; type: TypeAvantage; code: string };

/**
 * Une rubrique de l'agenda, repliable. L'agenda s'allongeait d'une carte par
 * rendez-vous et par demande : sur téléphone, il fallait faire défiler
 * plusieurs écrans pour atteindre ce qui comptait. Le titre et le compteur
 * restent visibles repliés : ce qu'il y a dedans se lit sans l'ouvrir.
 */
function Rubrique({
  titre,
  nombre,
  pastille,
  ouvert,
  principal = false,
  children,
}: {
  titre: string;
  nombre: number;
  /** Classes de la pastille du compteur. */
  pastille: string;
  ouvert: boolean;
  /** Premier titre de la page (h1) plutôt qu'un h2. */
  principal?: boolean;
  children: React.ReactNode;
}) {
  const Titre = principal ? "h1" : "h2";
  return (
    <details open={ouvert} className="group/rubrique">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl py-1 [&::-webkit-details-marker]:hidden">
        <Titre className="font-display text-2xl font-bold">{titre}</Titre>
        {nombre > 0 && (
          <span className={`rounded-full px-3 py-1 text-sm font-semibold ${pastille}`}>{nombre}</span>
        )}
        <span
          aria-hidden
          className="ml-auto rounded-full border border-pink-100 px-3 py-1 text-xs text-foreground/60"
        >
          <span className="group-open/rubrique:hidden">Déplier ▾</span>
          <span className="hidden group-open/rubrique:inline">Replier ▴</span>
        </span>
      </summary>
      {children}
    </details>
  );
}

function CarteRdv({
  rdv,
  nouvelle,
  lienAcompteConfigure,
  avantages,
  creneauxLibres,
  choixLibres,
  variantes,
  acompteAlaConfirmation = false,
  heuresDattente = null,
  ouvert = false,
}: {
  rdv: RdvComplet;
  nouvelle: boolean;
  lienAcompteConfigure: boolean;
  avantages: AvantageEnAttente[];
  creneauxLibres: Creneau[];
  choixLibres: ChoixCreneau[];
  /** Variantes disponibles, par « acte|technique ». */
  variantes: Map<string, Variante[]>;
  /** Accepter cet horaire déclenchera une demande d'acompte. */
  acompteAlaConfirmation?: boolean;
  /** Renseigné quand la demande dort depuis plus de trois jours. */
  heuresDattente?: number | null;
  /** Dépliée à l'affichage : les demandes, qui attendent un geste. */
  ouvert?: boolean;
}) {
  const badge = BADGES[rdv.statut] ?? BADGES.EN_ATTENTE;
  const totalRdv = totalTarifs(rdv.lignes.map((l) => l.prestation));
  // Ce qui demande attention reste visible carte repliée : sans ces repères,
  // replier reviendrait à cacher un acompte en souffrance ou une réponse attendue.
  const acompteEnSuspens =
    rdv.statut !== "ANNULE" && rdv.acompteDemandeLe !== null && rdv.acompteRegleLe === null;
  const propositionEnCours = rdv.decalages[0]?.statut === "EN_ATTENTE";
  return (
    <details open={ouvert} className="group rounded-2xl border border-pink-100 bg-white">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-5 py-3 [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="font-semibold capitalize">
            {formatJour(rdv.debut)} · {formatHeure(rdv.debut)}
          </span>
          <span className="font-medium text-pink-600">
            {rdv.cliente.prenom} {rdv.cliente.nom}
          </span>
          <span className="text-sm text-foreground/60 group-open:hidden">
            {rdv.lignes.map((l) => l.prestation.nom).join(" + ") || "sans prestation"}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {acompteEnSuspens && (
            <span title="Acompte demandé, pas encore reçu" className="text-sm group-open:hidden">
              💳
            </span>
          )}
          {propositionEnCours && (
            <span title="Autre horaire proposé, sans réponse" className="text-sm group-open:hidden">
              ⏳
            </span>
          )}
          {avantages.length > 0 && rdv.statut !== "ANNULE" && (
            <span title="Avantage à déduire" className="text-sm group-open:hidden">
              🎁
            </span>
          )}
          {heuresDattente !== null && (
            <span className="rounded-full bg-amber-200 px-3 py-1 text-xs font-semibold text-amber-900">
              Attend depuis {Math.floor(heuresDattente / 24)} jour
              {Math.floor(heuresDattente / 24) > 1 ? "s" : ""}
            </span>
          )}
          {nouvelle && (
            <span className="rounded-full bg-violet-100 px-3 py-1 text-xs font-semibold text-violet-800">
              Nouvelle cliente
            </span>
          )}
          {rdv.creneauPropose && (
            <span className="rounded-full bg-sky-100 px-3 py-1 text-xs font-semibold text-sky-900">
              Horaire proposé
            </span>
          )}
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ${badge.classes}`}>
            {badge.label}
          </span>
          <span aria-hidden className="text-xs text-foreground/40 transition group-open:rotate-180">
            ▾
          </span>
        </span>
      </summary>
      <div className="px-5 pb-4">
      <ul className="text-sm">
        {rdv.lignes.map((ligne) => {
          // Ajustable seulement s'il existe une autre variante, et seulement
          // tant que la pose n'a pas eu lieu : corriger le niveau d'un
          // rendez-vous déjà réalisé ne préviendrait plus personne à temps.
          const groupe = variantes.get(`${ligne.prestation.typeActe}|${ligne.prestation.typePose}`) ?? [];
          const ajustable =
            groupe.length > 1 && (rdv.statut === "EN_ATTENTE" || rdv.statut === "CONFIRME");
          return (
            <li key={ligne.id}>
              {ligne.prestation.nom}
              {ligne.automatique && <span className="text-foreground/50"> (dépose ajoutée)</span>} ·{" "}
              <span className="font-medium text-pink-600">
                {formatPrix(ligne.prestation.prixCents, ligne.prestation.aPartirDe)}
              </span>
              {ajustable && (
                <>
                  {" · "}
                  <AjusterPrestation
                    ligneId={ligne.id}
                    prestationActuelleId={ligne.prestationId}
                    variantes={groupe}
                  />
                </>
              )}
            </li>
          );
        })}
        {rdv.lignes.length > 1 && (
          <li className="mt-0.5 font-semibold">
            Total ·{" "}
            <span className="text-pink-600">
              {formatPrix(totalRdv.prixCents, totalRdv.aPartirDe)}
            </span>
          </li>
        )}
      </ul>
      {rdv.etatOngles && (
        <p className="mt-1 text-xs text-foreground/60">
          Ongles à l&rsquo;arrivée : {LIBELLE_ETAT[rdv.etatOngles]}
          {rdv.typePoseActuel ? ` (${LIBELLE_POSE[rdv.typePoseActuel]})` : ""}
        </p>
      )}
      <p className="mt-1 text-sm text-foreground/70">
        <Link href={`/admin/clientes/${rdv.cliente.id}`} className="font-medium text-pink-600 hover:underline">
          {rdv.cliente.prenom} {rdv.cliente.nom}
        </Link>{" "}
        · <a href={`tel:${rdv.cliente.telephone}`} className="hover:underline">{rdv.cliente.telephone}</a>{" "}
        · <a href={`mailto:${rdv.cliente.email}`} className="hover:underline">{rdv.cliente.email}</a>
      </p>
      <p className="mt-1 text-xs">
        <Link href={`/admin/declaration/${rdv.id}`} className="text-pink-600 hover:underline">
          📄 Déclaration santé
        </Link>
        {!rdv.consentementSante && (
          <span className="ml-2 font-medium text-amber-700">à faire signer au salon</span>
        )}
        {rdv.annulationDemandeeLe && rdv.statut !== "ANNULE" && (
          <span className="ml-2 font-medium text-red-700">🛑 annulation demandée</span>
        )}
      </p>
      {rdv.noteCliente && (
        <p className="mt-2 rounded-xl bg-pink-50 px-4 py-2 text-sm text-foreground/80">
          💬 {rdv.noteCliente}
        </p>
      )}
      {(rdv.inspiration || rdv.inspirations.length > 0) && (
        <div className="mt-2 rounded-xl bg-pink-50 px-4 py-3 text-sm text-foreground/80">
          <p className="text-xs font-semibold uppercase tracking-wide text-pink-500">Inspiration</p>
          {rdv.inspiration && <p className="mt-1">{rdv.inspiration}</p>}
          {rdv.inspirations.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {rdv.inspirations.map((image) => (
                <a key={image.id} href={image.url} target="_blank" rel="noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={image.url}
                    alt="Inspiration de la cliente"
                    className="h-24 w-24 rounded-xl border border-pink-200 object-cover transition hover:opacity-90"
                  />
                </a>
              ))}
            </div>
          )}
        </div>
      )}
      {/* Une habituée à qui Zélia a demandé un acompte n'est pas « nouvelle » :
          sans la seconde condition, son suivi d'acompte restait invisible. */}
      {(nouvelle || rdv.acompteDemandeLe || rdv.acompteRegleLe) && rdv.statut !== "ANNULE" && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-violet-50 px-4 py-2 text-sm">
          {rdv.maintenuManuellementLe && !rdv.acompteRegleLe && (
            <span
              className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800"
              title="Rétabli sans acompte : le site ne l'annulera pas automatiquement."
            >
              🛡 Maintenu sans acompte le {formatJour(rdv.maintenuManuellementLe)}
            </span>
          )}
          {rdv.acompteRegleLe ? (
            <span className="font-medium text-violet-900">
              💳 Acompte reçu le {formatJour(rdv.acompteRegleLe)}
            </span>
          ) : (
            <>
              <span className="text-violet-900">
                {rdv.acompteDemandeLe ? (
                  `💳 Lien d'acompte envoyé le ${formatJour(rdv.acompteDemandeLe)}, en attente de paiement`
                ) : rdv.maintenuManuellementLe ? null : (
                  <strong className="text-red-700">⚠ Aucun lien d&rsquo;acompte n&rsquo;est parti</strong>
                )}
              </span>
              <form action={marquerAcompteRegle.bind(null, rdv.id, true)}>
                <button
                  type="submit"
                  className="rounded-full border border-violet-300 bg-white px-3 py-1 text-xs font-medium text-violet-700 transition hover:bg-violet-100"
                >
                  Acompte reçu
                </button>
              </form>
              {rdv.acompteReference && (
                <form action={verifierAcompteMaintenant.bind(null, rdv.id)}>
                  <button
                    type="submit"
                    title="Interroger SumUp maintenant"
                    className="rounded-full border border-violet-300 bg-white px-3 py-1 text-xs font-medium text-violet-700 transition hover:bg-violet-100"
                  >
                    Vérifier auprès de SumUp
                  </button>
                </form>
              )}
              {lienAcompteConfigure && (
                <form action={renvoyerLienAcompte.bind(null, rdv.id)}>
                  <button
                    type="submit"
                    className="rounded-full border border-violet-300 bg-white px-3 py-1 text-xs font-medium text-violet-700 transition hover:bg-violet-100"
                  >
                    {rdv.acompteDemandeLe ? "Renvoyer le lien" : "Envoyer le lien"}
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      )}

      {(rdv.remiseFilleule || avantages.length > 0) && rdv.statut !== "ANNULE" && (
        <div className="mt-2 rounded-xl bg-pink-50 px-4 py-3 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-pink-500">
            À déduire à l&rsquo;encaissement
          </p>
          {rdv.remiseFilleule && (
            <p className="mt-1 font-medium text-pink-800">
              💕 −{rdv.remiseFilleulePourcent ?? REMISE_FILLEULE_POURCENT} % sur la première prestation d&rsquo;une filleule
            </p>
          )}
          {avantages.map((avantage) => (
            <div key={avantage.id} className="mt-1 flex flex-wrap items-center gap-2">
              <span className="font-medium text-pink-800">
                🎁 {LIBELLE_AVANTAGE[avantage.type]}
              </span>
              <code className="rounded bg-white px-2 py-0.5 text-xs text-pink-700">
                {avantage.code}
              </code>
              <form action={marquerAvantageUtilise.bind(null, avantage.id, true)}>
                <button
                  type="submit"
                  className="rounded-full border border-pink-300 bg-white px-3 py-1 text-xs font-medium text-pink-700 transition hover:bg-pink-100"
                >
                  Utilisé
                </button>
              </form>
            </div>
          ))}
        </div>
      )}

      {rdv.statut === "ANNULE" && (
        <p className="mt-2 text-xs text-foreground/60">
          {rdv.annulationNotifieeLe
            ? `✉️ Cliente prévenue de l'annulation le ${formatJour(rdv.annulationNotifieeLe)}`
            : "⚠ Annulé sans message à la cliente."}
        </p>
      )}

      {rdv.decaleLe && rdv.debutInitial && (
        <p className="mt-2 text-xs text-foreground/60">
          ↔ Déplacé le {formatJour(rdv.decaleLe)} · initialement le {formatJour(rdv.debutInitial)} à{" "}
          {formatHeure(rdv.debutInitial)}
        </p>
      )}
      {(() => {
        const p = rdv.decalages[0];
        if (!p) return null;
        if (p.statut === "EN_ATTENTE") {
          return (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
              <span>
                ⏳ <strong>Autre horaire proposé : {formatJour(p.debut)} à {formatHeure(p.debut)}</strong>
                {" "}· envoyé le {formatJour(p.creeLe)}
                {p.relanceEnvoyeeLe ? `, relancée le ${formatJour(p.relanceEnvoyeeLe)}` : ""}, sans
                réponse. Ce créneau lui est réservé.
              </span>
              <RetirerProposition propositionId={p.id} />
            </div>
          );
        }
        // Une réponse reste affichée une semaine : le temps que Zélia la voie.
        const recente = (p.reponduLe ?? p.creeLe).getTime() > new Date().getTime() - 7 * JOUR_MS;
        if (!recente) return null;
        const texte =
          p.statut === "ACCEPTEE"
            ? `✓ ${rdv.cliente.prenom} a accepté le nouvel horaire le ${formatJour(p.reponduLe ?? p.creeLe)}.`
            : p.statut === "REFUSEE"
              ? `✗ ${rdv.cliente.prenom} a préféré garder son horaire (réponse le ${formatJour(p.reponduLe ?? p.creeLe)}).`
              : p.statut === "EXPIREE"
                ? `Proposition du ${formatJour(p.debut)} expirée sans réponse.`
                : null;
        return texte ? <p className="mt-2 text-xs text-foreground/65">{texte}</p> : null;
      })()}

      {acompteAlaConfirmation && (
        <p className="mt-3 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          ⚠ {rdv.creneauPropose ? "Accepter cet horaire" : "Confirmer"} enverra une{" "}
          <strong>demande d&rsquo;acompte</strong> à {rdv.cliente.prenom}
          {rdv.creneauPropose ? "" : " : aucun lien ne lui est encore parvenu"}. Si vous la
          connaissez déjà, confirmez sans acompte, ou dispensez-la depuis sa fiche.
        </p>
      )}
      {/* Confirmer ne vaut pas encaisser : sans cette ligne, un rendez-vous
          confirmé passait pour réglé. */}
      {rdv.statut === "EN_ATTENTE" && rdv.acompteDemandeLe && !rdv.acompteRegleLe && (
        <p className="mt-3 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          ⚠ <strong>Acompte demandé le {formatJour(rdv.acompteDemandeLe)}, pas encore reçu.</strong>{" "}
          Vous pourrez confirmer dès qu&rsquo;il arrive : le site le constate seul et vous prévient
          par e-mail.{" "}
          {rdv.acompteLimite
            ? `La cliente a jusqu’à ${formatHeure(rdv.acompteLimite)} pour le régler ; sinon la demande s’annule d’elle-même et le créneau est libéré.`
            : `Sans règlement, la demande sera annulée par le site ${
                new Date(rdv.acompteDemandeLe.getTime() + DELAI_EXPIRATION_ACOMPTE_MS) < new Date()
                  ? "dès son prochain passage, le lendemain matin"
                  : `à partir du ${formatJour(new Date(rdv.acompteDemandeLe.getTime() + DELAI_EXPIRATION_ACOMPTE_MS))}`
              }.`}{" "}
          Pour la garder sans acompte, choisissez « Confirmer sans acompte ».
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {rdv.statut === "EN_ATTENTE" &&
          (rdv.creneauPropose ? (
            // Horaire proposé par la cliente : le refus lui répond, là où
            // l'annulation ordinaire se contente de libérer le créneau.
            <>
              <BoutonStatut id={rdv.id} statut="CONFIRME" label="✓ Accepter l’horaire" />
              {/* L'acompte d'un horaire proposé part à l'acceptation, pas à la
                  demande : sans cet avertissement, Zélia déclenchait un lien de
                  paiement plusieurs jours après la réservation sans le voir
                  venir. Le second bouton lui laisse le choix. */}
              {(acompteAlaConfirmation || (rdv.acompteDemandeLe && !rdv.acompteRegleLe)) && (
                <BoutonStatut
                  id={rdv.id}
                  statut="CONFIRME"
                  label="Accepter sans demander d’acompte"
                  sansAcompte
                  discret
                />
              )}
              <AnnulationAvecMessage
                rendezVousId={rdv.id}
                confirme={false}
                creneauxLibres={creneauxLibres}
              />
            </>
          ) : (
            <>
              {/* Le rendez-vous ne se valide qu'après l'acompte : tant qu'il
                  n'est pas reçu, le bouton ordinaire laisse place à l'attente.
                  « Confirmer sans acompte » reste là pour une cliente connue. */}
              {rdv.acompteDemandeLe && !rdv.acompteRegleLe ? (
                <span className="rounded-full bg-pink-50 px-4 py-2 text-sm font-medium text-pink-700">
                  ⏳ En attente de l&rsquo;acompte
                  {rdv.acompteLimite && ` (jusqu’à ${formatHeure(rdv.acompteLimite)})`}
                </span>
              ) : (
                <BoutonStatut id={rdv.id} statut="CONFIRME" label="✓ Confirmer" />
              )}
              {(acompteAlaConfirmation || (rdv.acompteDemandeLe && !rdv.acompteRegleLe)) && (
                <BoutonStatut
                  id={rdv.id}
                  statut="CONFIRME"
                  label="Confirmer sans acompte"
                  sansAcompte
                  discret
                />
              )}
              <AnnulationAvecMessage
                rendezVousId={rdv.id}
                confirme={false}
                creneauxLibres={creneauxLibres}
              />
            </>
          ))}
        {/* Position unique, quel que soit le statut : la validation fait passer
            le rendez-vous de « confirmé » à « terminé », et un composant qui
            changerait de branche serait démonté puis remonté — le message
            annonçant le palier débloqué disparaîtrait avant d'être lu. */}
        {(rdv.statut === "CONFIRME" || rdv.statut === "TERMINE") && (
          <ValidationVenue
            rendezVousId={rdv.id}
            prenomMarraine={rdv.cliente.parraine?.prenom}
            dejaValide={rdv.statut === "TERMINE"}
            commentaire={rdv.commentaireVisite}
            passe={rdv.fin <= new Date()}
            lignes={rdv.lignes.map((l) => ({
              id: l.id,
              nom: l.prestation.nom,
              prixCents: l.prixCents ?? l.prestation.prixCents,
              prixConfirme: l.prixConfirme,
              aPartirDe: l.prestation.aPartirDe,
            }))}
            finPrevue={heureChamp(rdv.fin)}
            finReelle={rdv.finReelle ? heureChamp(rdv.finReelle) : null}
          />
        )}
        {(rdv.statut === "EN_ATTENTE" || rdv.statut === "CONFIRME") && rdv.debut > new Date() && (
          <DecalageRdv
            rendezVousId={rdv.id}
            debutActuel={`${jourParis(rdv.debut)}T${heureChamp(rdv.debut)}`}
            choixLibres={choixLibres}
          />
        )}
        {rdv.statut === "CONFIRME" && (
          <>
            <BoutonStatut id={rdv.id} statut="NO_SHOW" label="Absente" />
            <AnnulationAvecMessage
              rendezVousId={rdv.id}
              confirme
              creneauxLibres={creneauxLibres}
            />
          </>
        )}
        {(rdv.statut === "ANNULE" || rdv.statut === "NO_SHOW") && (
          <BoutonRetablir
            rendezVousId={rdv.id}
            acompteDemande={rdv.acompteDemandeLe !== null && rdv.acompteRegleLe === null}
            aVenir={rdv.debut > new Date()}
          />
        )}
      </div>
      </div>
    </details>
  );
}

export default async function Agenda({
  searchParams,
}: {
  searchParams: Promise<{ mois?: string }>;
}) {
  // Les réservations dont l'acompte n'a pas été réglé à temps disparaissent
  // des demandes avant l'affichage, plutôt qu'au prochain passage de la tâche.
  await expirerReservationsNonFinalisees();
  const maintenant = new Date();
  const ilYa14Jours = new Date(maintenant.getTime() - 14 * 24 * 60 * 60 * 1000);

  // Le calendrier montre le mois demandé, les listes restent centrées sur
  // l'actualité : naviguer en juin ne doit pas vider « Demandes à confirmer ».
  const { mois: moisDemandeCle } = await searchParams;
  // Préférences d'affichage du calendrier, retenues par cookie (cf.
  // CalendrierInteractif) : lues ici pour que la page s'affiche d'emblée telle
  // que Zélia l'a laissée.
  const preferences = await cookies();
  const masquesCookie = preferences.get("cal_masques")?.value;
  const masquesCalendrier =
    masquesCookie === undefined
      ? MASQUES_PAR_DEFAUT
      : masquesCookie === "aucun"
        ? []
        : masquesCookie.split(",").filter(Boolean);
  const detailCalendrier = preferences.get("cal_detail")?.value === "1";
  const { annee, mois } = moisDemande(moisDemandeCle);
  const bornes = bornesMois(annee, mois);

  const [rdvs, acompte, listeAttente, avantagesEnAttente, rdvsDuMois, congesDuMois, clientes, catalogue, ouvertures, creneauxLibres] =
    await Promise.all([
      prisma.rendezVous.findMany({
        where: { debut: { gte: ilYa14Jours } },
        include: {
          cliente: { include: { parraine: { select: { prenom: true } } } },
          inspirations: true,
          lignes: { include: { prestation: true }, orderBy: { ordre: "asc" } },
          // La dernière proposition d'horaire suffit : c'est son suivi qu'on affiche.
          decalages: { orderBy: { creeLe: "desc" }, take: 1 },
        },
        orderBy: { debut: "asc" },
      }),
      reglagesAcompte(),
      prisma.listeAttente.findMany({ where: { notifieeLe: null }, orderBy: { creeLe: "asc" } }),
      prisma.avantageParrainage.findMany({
        where: { utiliseLe: null },
        select: { id: true, clienteId: true, type: true, code: true },
      }),
      prisma.rendezVous.findMany({
        where: { debut: { gte: bornes.debut, lt: bornes.fin } },
        select: {
          id: true,
          debut: true,
          fin: true,
          statut: true,
          cliente: { select: { id: true, prenom: true, nom: true } },
          lignes: { select: { prestation: { select: { nom: true } } }, orderBy: { ordre: "asc" } },
        },
      }),
      prisma.indisponibilite.findMany({
        where: { debut: { lt: bornes.fin }, fin: { gt: bornes.debut } },
      }),
      prisma.cliente.findMany({
        where: { bloqueeLe: null },
        select: { id: true, prenom: true, nom: true, telephone: true },
        orderBy: [{ nom: "asc" }, { prenom: "asc" }],
      }),
      prisma.prestation.findMany({
        where: { active: true },
        select: {
          id: true,
          nom: true,
          categorie: true,
          dureeMin: true,
          prixCents: true,
          aPartirDe: true,
          typeActe: true,
          typePose: true,
        },
        orderBy: { ordre: "asc" },
      }),
      prisma.disponibilite.findMany(),
      getCreneauxDisponibles(),
    ]);

  // Les horaires proposés qui déclencheront une demande d'acompte à
  // l'acceptation. Calculé ici, sur les seules cartes concernées, plutôt que
  // deviné dans la carte : c'est la même fonction qui décidera vraiment à
  // l'acceptation, donc l'avertissement ne peut pas mentir.
  const proposesATrancher = rdvs.filter(
    (r) => r.statut === "EN_ATTENTE" && !r.acompteDemandeLe && r.debut > maintenant
  );
  const acompteAlaConfirmation = new Set<string>();
  for (const rdv of proposesATrancher) {
    if (await acompteADemander(rdv.clienteId, rdv.id)) acompteAlaConfirmation.add(rdv.id);
  }

  // Les variantes d'une même prestation : même technique, même nature d'acte,
  // c'est-à-dire les quatre niveaux de nail art d'une même pose. Groupées ici
  // plutôt qu'interrogées carte par carte, ce qui ferait une requête par ligne
  // de rendez-vous affichée.
  const variantes = new Map<string, Variante[]>();
  for (const prestation of catalogue) {
    const cle = `${prestation.typeActe}|${prestation.typePose}`;
    variantes.set(cle, [...(variantes.get(cle) ?? []), prestation]);
  }

  // Jours de repos : aucune ouverture ne s'applique. Les hachures du calendrier
  // le disent d'un coup d'œil, là où l'absence de rendez-vous ne distingue pas
  // un jour fermé d'un jour creux.
  const ouvertLe = (cleJour: string) => {
    const [a, m, j] = cleJour.split("-").map(Number);
    const jourSemaine = ((new Date(Date.UTC(a, m - 1, j, 12)).getUTCDay() + 6) % 7) + 1;
    return ouvertures.some((o) => o.jourSemaine === jourSemaine && ouvertureActive(o, cleJour));
  };

  // Créneaux libres au format du champ de date, pour « Changer l'horaire ».
  const champParis = (d: Date) => `${jourParis(d)}T${heureChamp(d)}`;
  const choixLibres: ChoixCreneau[] = creneauxLibres.slice(0, 40).map((c) => ({
    valeur: champParis(new Date(c.debut)),
    libelle: `${c.jourLabel} · ${c.heureLabel}`,
  }));

  // Demain 9 h : la valeur qu'on corrige le moins souvent.
  const demain = new Date(maintenant.getTime() + JOUR_MS);
  const dateParDefaut = `${jourParis(demain)}T09:00`;

  const grille = grilleMois(annee, mois, [
    ...rdvsDuMois.map((r) => ({
      id: r.id,
      debut: r.debut,
      fin: r.fin,
      titre: `${r.cliente.prenom} ${r.cliente.nom.slice(0, 1)}.`,
      soustitre: r.lignes.map((l) => l.prestation.nom).join(" + ") || undefined,
      statut: r.statut,
      lien: `/admin/clientes/${r.cliente.id}`,
    })),
    // Les congés couvrent souvent plusieurs jours : on en pose un par journée
    // touchée, sinon une semaine bloquée n'apparaîtrait que dans sa case de
    // départ et le reste semblerait libre.
    ...congesDuMois.flatMap((conge) => joursCouverts(conge, bornes)),
  ], ouvertLe);
  // Regroupés par cliente : chaque carte de rendez-vous rappelle ce qui reste
  // à appliquer, sinon Zélia devrait ouvrir la fiche pour le savoir.
  const avantagesParCliente = new Map<string, typeof avantagesEnAttente>();
  for (const avantage of avantagesEnAttente) {
    const liste = avantagesParCliente.get(avantage.clienteId) ?? [];
    liste.push(avantage);
    avantagesParCliente.set(avantage.clienteId, liste);
  }

  // Nouvelle cliente : ni dispensée, ni connue par une venue ou un acompte
  // réglé — la règle même qui décide de l'acompte (`rendezVousQuiFontConnaitre`).
  // Compter « tout rendez-vous non annulé » faisait passer pour connue une
  // cliente à sa deuxième demande, et masquait son suivi d'acompte.
  const comptes = await prisma.rendezVous.groupBy({
    by: ["clienteId"],
    where: rendezVousQuiFontConnaitre(maintenant),
    _count: { _all: true },
  });
  const nbParCliente = new Map(comptes.map((c) => [c.clienteId, c._count._all]));
  const estNouvelle = (rdv: RdvComplet) =>
    rdv.statut !== "ANNULE" &&
    !rdv.cliente.acompteDispense &&
    (nbParCliente.get(rdv.clienteId) ?? 0) - (faitConnaitre(rdv, maintenant) ? 1 : 0) <= 0;

  // La date seule décide de la section, jamais le statut — deux raisons :
  // un rendez-vous validé avant son heure de fin resterait sinon introuvable,
  // et un rendez-vous futur annulé par erreur le devenait déjà, son bouton
  // « Réactiver » étant alors hors d'atteinte. Chaque rendez-vous apparaît
  // ainsi exactement une fois, son badge disant où il en est.
  // Une demande sans réponse retient son créneau sans limite : rien ne l'expire,
  // et c'est un choix — refuser à la place de Zélia une cliente qu'elle comptait
  // peut-être accepter serait pire. Ce qui manquait, c'est de la voir. Les plus
  // anciennes passent donc en tête, avec le nombre d'heures écoulées.
  const DORT_DEPUIS_MS = 72 * 60 * 60 * 1000;
  const heuresDepuis = (rdv: RdvComplet) =>
    Math.floor((maintenant.getTime() - rdv.creeLe.getTime()) / 3_600_000);
  // Demandes d'annulation des clientes : rien n'est annulé tant que Zélia n'a
  // pas validé. Les plus proches en premier, ce sont les plus urgentes.
  const demandesAnnulation = rdvs
    .filter((r) => r.annulationDemandeeLe !== null && r.statut !== "ANNULE" && r.fin >= maintenant)
    .sort((a, b) => a.debut.getTime() - b.debut.getTime());

  // Annulations à vérifier : ce que le site a annulé lui-même, et — pour la
  // période où il ne le marquait pas encore — ce qui ressemble à une
  // annulation automatique. Le second cas est une heuristique et se présente
  // comme telle : un rendez-vous futur annulé, acompte demandé, jamais
  // constaté. Zélia sait lesquels elle a annulés elle-même ; l'écran ne le
  // devine pas à sa place, il lui montre la liste.
  const aVerifier = rdvs.filter(
    (r) =>
      r.statut === "ANNULE" &&
      r.fin >= maintenant &&
      // Tranché par « Laisser annulé » : Zélia l'a examiné, la cliente est
      // prévenue, plus rien à vérifier.
      r.annulationConfirmeeLe === null &&
      (r.annuleAutomatiquementLe !== null ||
        (r.acompteDemandeLe !== null && r.acompteRegleLe === null))
  );

  // Acomptes que le site ne peut pas trancher seul : partis avec le lien
  // réutilisable, donc sans référence à interroger, et en souffrance depuis
  // plus de deux jours. À cocher « reçu » ou à annuler — à la main.
  const limiteAcompte = new Date(maintenant.getTime() - DELAI_EXPIRATION_ACOMPTE_MS);
  const acomptesALaMain = rdvs.filter(
    (r) =>
      (r.statut === "CONFIRME" || r.statut === "EN_ATTENTE") &&
      r.fin >= maintenant &&
      r.acompteReference === null &&
      r.acompteDemandeLe !== null &&
      r.acompteDemandeLe < limiteAcompte &&
      r.acompteRegleLe === null
  );

  const enAttente = rdvs
    .filter((r) => r.statut === "EN_ATTENTE" && r.fin >= maintenant)
    .sort((a, b) => a.creeLe.getTime() - b.creeLe.getTime());
  const dorment = enAttente.filter(
    (r) => maintenant.getTime() - r.creeLe.getTime() >= DORT_DEPUIS_MS
  );
  const aVenir = rdvs.filter((r) => r.statut !== "EN_ATTENTE" && r.fin >= maintenant);
  const passes = rdvs.filter((r) => r.fin < maintenant).reverse();
  // Passés mais encore « confirmés » : la venue reste à valider, d'où le
  // compteur de la rubrique et les cartes dépliées d'office.
  const aValider = passes.filter((r) => r.statut === "CONFIRME");

  return (
    <div className="space-y-10">
      <section>
        <div className="mb-4 flex flex-wrap items-start gap-3">
          <FormulaireRdvManuel
            clientes={clientes}
            prestations={catalogue}
            dateParDefaut={dateParDefaut}
            maintenantMs={maintenant.getTime()}
          />
          <FormulaireCreneauPerso dateParDefaut={dateParDefaut} />
        </div>
        <CalendrierMois grille={grille} masques={masquesCalendrier} detail={detailCalendrier} />
      </section>

      {demandesAnnulation.length > 0 && (
        <section className="rounded-3xl border-2 border-amber-200 bg-amber-50 p-5">
          <h1 className="font-display text-2xl font-bold text-amber-900">
            Demandes d&rsquo;annulation{" "}
            <span className="ml-1 rounded-full bg-amber-600 px-3 py-1 align-middle text-sm font-semibold text-white">
              {demandesAnnulation.length}
            </span>
          </h1>
          <p className="mt-1 text-sm text-amber-900/80">
            Ces clientes demandent à annuler. Le rendez-vous reste réservé tant que vous
            n&rsquo;avez pas répondu ; en validant, la cliente reçoit la confirmation par e-mail et
            SMS et le créneau se libère.
          </p>
          <div className="mt-4 grid gap-2">
            {demandesAnnulation.map((rdv) => (
              <div
                key={rdv.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-amber-100 bg-white px-5 py-3 text-sm"
              >
                <Link
                  href={`/admin/clientes/${rdv.clienteId}`}
                  className="font-medium text-pink-600 hover:underline"
                >
                  {rdv.cliente.prenom} {rdv.cliente.nom}
                </Link>
                <span className="capitalize">
                  {formatJour(rdv.debut)} · {formatHeure(rdv.debut)}
                </span>
                <span className="min-w-40 flex-1 text-foreground/70">
                  {rdv.lignes.map((l) => l.prestation.nom).join(" + ")}
                </span>
                <span className="w-full text-xs text-foreground/60">
                  Demandée le {formatJour(rdv.annulationDemandeeLe!)} à{" "}
                  {formatHeure(rdv.annulationDemandeeLe!)}
                  {rdv.acompteRegleLe ? " · acompte réglé (prévenance à temps : il reste acquis pour un report)" : ""}
                  {rdv.motifAnnulation ? ` · « ${rdv.motifAnnulation} »` : ""}
                </span>
                <ReponseDemandeAnnulation rendezVousId={rdv.id} />
              </div>
            ))}
          </div>
        </section>
      )}

      {aVerifier.length > 0 && (
        <section className="rounded-3xl border-2 border-red-200 bg-red-50 p-5">
          <h1 className="font-display text-2xl font-bold text-red-900">
            Annulations à vérifier{" "}
            <span className="ml-1 rounded-full bg-red-600 px-3 py-1 text-sm font-semibold text-white align-middle">
              {aVerifier.length}
            </span>
          </h1>
          <p className="mt-1 text-sm text-red-900/80">
            Ces rendez-vous à venir ont été annulés alors qu&rsquo;un acompte était demandé sans
            être constaté. Pour chacun, une décision :
          </p>
          <ul className="mt-2 space-y-1 text-sm text-red-900/80">
            <li>
              <strong>Rétablir sans acompte</strong> : elle a réglé (espèces, virement…) ou vous
              la gardez quand même. Le site ne l&rsquo;annulera plus.
            </li>
            <li>
              <strong>Rétablir · 48 h pour régler</strong> : vous voulez l&rsquo;acompte. Elle
              reçoit un lien neuf ; sans règlement sous 48 h, le créneau est de nouveau libéré.
            </li>
            <li>
              <strong>Laisser annulé</strong> : elle reçoit un e-mail et un SMS clairs —
              rendez-vous annulé, ne pas se présenter — et la ligne disparaît d&rsquo;ici.
            </li>
            <li>
              <strong>×</strong> (en haut à droite) : la ligne disparaît d&rsquo;ici,{" "}
              <strong>sans aucun message</strong>. Pour une cliente qui a déjà repris un autre
              rendez-vous, par exemple.
            </li>
          </ul>
          <div className="mt-4 grid gap-2">
            {aVerifier.map((rdv) => (
              <div
                key={rdv.id}
                className="relative flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-red-100 bg-white py-3 pl-5 pr-11 text-sm"
              >
                <BoutonClasser rendezVousId={rdv.id} />
                <Link
                  href={`/admin/clientes/${rdv.clienteId}`}
                  className="font-medium text-pink-600 hover:underline"
                >
                  {rdv.cliente.prenom} {rdv.cliente.nom}
                </Link>
                <span className="capitalize">
                  {formatJour(rdv.debut)} · {formatHeure(rdv.debut)}
                </span>
                <span className="min-w-40 flex-1 text-foreground/70">
                  {rdv.lignes.map((l) => l.prestation.nom).join(" + ") || "sans prestation"}
                </span>
                <span className="text-xs text-foreground/55">
                  {rdv.annuleAutomatiquementLe
                    ? `annulé par le site le ${formatJour(rdv.annuleAutomatiquementLe)}`
                    : rdv.acompteDemandeLe
                      ? `acompte demandé le ${formatJour(rdv.acompteDemandeLe)}, non constaté`
                      : ""}
                  {" · "}
                  {rdv.annulationNotifieeLe ? (
                    `cliente prévenue le ${formatJour(rdv.annulationNotifieeLe)}`
                  ) : (
                    <strong className="text-red-700">⚠ cliente NON prévenue</strong>
                  )}
                </span>
                <BoutonRetablir
                  rendezVousId={rdv.id}
                  acompteDemande={rdv.acompteDemandeLe !== null && rdv.acompteRegleLe === null}
                  aVenir={rdv.debut > maintenant}
                  avecLaisser
                />
              </div>
            ))}
          </div>
        </section>
      )}

      <Rubrique
        principal
        titre="Demandes à confirmer"
        nombre={enAttente.length}
        pastille="bg-amber-100 text-amber-800"
        ouvert={enAttente.length > 0}
      >
        <p className="mt-1 text-sm text-foreground/60">
          Les plus anciennes d&rsquo;abord. Une demande retient son créneau tant qu&rsquo;elle
          n&rsquo;a pas de réponse.
        </p>
        {dorment.length > 0 && (
          <p className="mt-3 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-3 text-sm text-amber-900">
            <strong>
              {dorment.length} demande{dorment.length > 1 ? "s" : ""} attend
              {dorment.length > 1 ? "ent" : ""} depuis plus de trois jours.
            </strong>{" "}
            Chacune garde son créneau fermé aux autres clientes. Répondez-y, même pour refuser :
            le créneau se libère aussitôt.
          </p>
        )}
        <div className="mt-4 grid gap-3">
          {enAttente.length === 0 ? (
            <p className="rounded-2xl bg-pink-50 px-5 py-4 text-sm text-foreground/70">
              Aucune demande en attente 🤍
            </p>
          ) : (
            enAttente.map((rdv) => <CarteRdv
                key={rdv.id}
                rdv={rdv}
                heuresDattente={
                  maintenant.getTime() - rdv.creeLe.getTime() >= DORT_DEPUIS_MS
                    ? heuresDepuis(rdv)
                    : null
                }
                nouvelle={estNouvelle(rdv)}
                lienAcompteConfigure={Boolean(acompte.lien)}
                avantages={avantagesParCliente.get(rdv.clienteId) ?? []}
                creneauxLibres={creneauxLibres}
                choixLibres={choixLibres}
                variantes={variantes}
                acompteAlaConfirmation={acompteAlaConfirmation.has(rdv.id)}
                ouvert
              />)
          )}
        </div>
      </Rubrique>

      <Rubrique
        titre="Liste d’attente"
        nombre={listeAttente.length}
        pastille="bg-pink-100 text-pink-800"
        ouvert={false}
      >
        <p className="mt-1 text-sm text-foreground/60">
          Prévenues automatiquement par e-mail dès qu&rsquo;un rendez-vous est annulé, et
          seulement si le créneau libéré correspond à ce qu&rsquo;elles ont indiqué. Chacune
          n&rsquo;est prévenue qu&rsquo;une fois.
        </p>
        <div className="mt-4 grid gap-3">
          {listeAttente.length === 0 ? (
            <p className="rounded-2xl bg-pink-50 px-5 py-4 text-sm text-foreground/70">
              Personne en attente pour le moment.
            </p>
          ) : (
            listeAttente.map((personne) => (
              <div
                key={personne.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-pink-100 bg-white px-5 py-3"
              >
                <div className="text-sm">
                  <p className="font-medium">
                    {personne.prenom} ·{" "}
                    <a href={`mailto:${personne.email}`} className="hover:underline">
                      {personne.email}
                    </a>
                    {personne.telephone && (
                      <>
                        {" "}
                        ·{" "}
                        <a href={`tel:${personne.telephone}`} className="hover:underline">
                          {personne.telephone}
                        </a>
                      </>
                    )}
                  </p>
                  {/* Ce que la personne accepterait : c'est cette ligne qui
                      dit si l'annulation du jour la concerne. */}
                  <p className="mt-0.5 text-foreground/70">
                    🗓 {resumePreference(personne)}
                  </p>
                  {personne.note && (
                    <p className="mt-0.5 text-foreground/70">💬 {personne.note}</p>
                  )}
                  <p className="mt-0.5 text-xs text-foreground/50">
                    Depuis le {formatJour(personne.creeLe)}
                  </p>
                </div>
                <form action={supprimerListeAttente.bind(null, personne.id)}>
                  <button
                    type="submit"
                    className="rounded-full border border-pink-200 px-3 py-1 text-xs font-medium text-pink-600 transition hover:bg-pink-50"
                  >
                    Retirer
                  </button>
                </form>
              </div>
            ))
          )}
        </div>
      </Rubrique>

      <Rubrique
        titre="Rendez-vous à venir"
        nombre={aVenir.length}
        pastille="bg-emerald-100 text-emerald-800"
        ouvert
      >
        <p className="mt-1 text-sm text-foreground/60">
          Cliquez sur un rendez-vous pour le déplier. 💳 acompte en attente · ⏳ autre horaire
          proposé · 🎁 avantage à déduire.
        </p>
        {acomptesALaMain.length > 0 && (
          <p className="mt-3 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-3 text-sm text-amber-900">
            <strong>
              {acomptesALaMain.length} acompte{acomptesALaMain.length > 1 ? "s" : ""} demandé
              {acomptesALaMain.length > 1 ? "s" : ""} depuis plus de deux jours sans règlement
              constaté
            </strong>{" "}
            — {acomptesALaMain.map((r) => r.cliente.prenom).join(", ")}. Partis avec le lien
            réutilisable, le site ne peut pas savoir s&rsquo;ils ont été réglés : il ne les
            annulera <strong>jamais</strong> de lui-même. À vous de cocher « Acompte reçu » sur la
            carte, ou d&rsquo;annuler.
          </p>
        )}
        <div className="mt-4 grid gap-3">
          {aVenir.length === 0 ? (
            <p className="rounded-2xl bg-pink-50 px-5 py-4 text-sm text-foreground/70">
              Aucun rendez-vous confirmé à venir.
            </p>
          ) : (
            aVenir.map((rdv) => <CarteRdv
                key={rdv.id}
                rdv={rdv}
                nouvelle={estNouvelle(rdv)}
                lienAcompteConfigure={Boolean(acompte.lien)}
                avantages={avantagesParCliente.get(rdv.clienteId) ?? []}
                creneauxLibres={creneauxLibres}
                choixLibres={choixLibres}
                variantes={variantes}
                acompteAlaConfirmation={acompteAlaConfirmation.has(rdv.id)}
              />)
          )}
        </div>
      </Rubrique>

      <Rubrique
        titre="Passés récents (14 jours)"
        nombre={aValider.length}
        pastille="bg-amber-100 text-amber-800"
        ouvert={aValider.length > 0}
      >
        {aValider.length > 0 && (
          <p className="mt-1 text-sm text-foreground/60">
            {aValider.length} venue{aValider.length > 1 ? "s" : ""} à valider (« Elle est bien
            venue ») : dépliée{aValider.length > 1 ? "s" : ""} ci-dessous.
          </p>
        )}
        <div className="mt-4 grid gap-3">
          {passes.length === 0 ? (
            <p className="rounded-2xl bg-pink-50 px-5 py-4 text-sm text-foreground/70">
              Rien sur les 14 derniers jours.
            </p>
          ) : (
            passes.map((rdv) => <CarteRdv
                key={rdv.id}
                rdv={rdv}
                nouvelle={estNouvelle(rdv)}
                lienAcompteConfigure={Boolean(acompte.lien)}
                avantages={avantagesParCliente.get(rdv.clienteId) ?? []}
                creneauxLibres={creneauxLibres}
                choixLibres={choixLibres}
                variantes={variantes}
                acompteAlaConfirmation={acompteAlaConfirmation.has(rdv.id)}
                ouvert={rdv.statut === "CONFIRME"}
              />)
          )}
        </div>
      </Rubrique>
    </div>
  );
}
