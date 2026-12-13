import { Fragment, useEffect, useRef, useState } from 'react';
import { useAuth } from '../hooks/useAuth';
import { getName } from '../utils/files';
import {
  cacheCohort,
  deleteMyRecoEvents,
  emitRecoEvent,
  fetchRecommendations,
  isRecoOptedOut,
  noteRecoAuthState,
  setRecoOptedOut,
} from '../services/recommendationsApi.js';

// Personalized recommendations rail (H1 MVP). It stays invisible unless the
// visitor is signed in, has not opted out, and the backend feature flag is
// on: any fetch error, disabled payload or empty result renders nothing.
export default function RecommendationsRail({ onOpenItem }) {
  const auth = useAuth();
  const { isAuthenticated, profile, user } = auth;
  const [optedOut, setOptedOut] = useState(() => isRecoOptedOut());
  const [groups, setGroups] = useState([]);
  const impressionsRef = useRef(new Set());

  useEffect(() => {
    const userId = user?.$id || user?.id || null;
    noteRecoAuthState(isAuthenticated, userId);
    if (isAuthenticated) cacheCohort(profile ?? {}, userId);
  }, [profile, isAuthenticated, user]);

  useEffect(() => {
    if (!isAuthenticated || optedOut) return undefined;
    const controller = new AbortController();

    fetchRecommendations(controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        if (!payload?.ok || !payload?.enabled || !Array.isArray(payload.groups)) {
          setGroups([]);
          return;
        }
        const visibleGroups = payload.groups
          .map((group, groupIndex) => ({
            id: String(group?.id || group?.items?.[0]?.group || groupIndex),
            title: group?.title || '',
            items: (Array.isArray(group?.items) ? group.items : [])
              .map((item) => ({
                path: String(item?.path || '').trim(),
                title: item?.title || '',
                reason: item?.reason || '',
                group: item?.group || '',
                rank: item?.rank,
              }))
              .filter((item) => item.path),
          }))
          .filter((group) => group.items.length > 0);

        for (const group of visibleGroups) {
          for (const item of group.items) {
            const impressionKey = `${group.id}:${item.path}:${item.rank}`;
            if (impressionsRef.current.has(impressionKey)) continue;
            impressionsRef.current.add(impressionKey);
            emitRecoEvent(
              {
                type: 'reco_impression',
                filePath: item.path,
                recoGroup: group.id || item.group,
                recoRank: item.rank,
              },
              { authenticated: true },
            );
          }
        }
        setGroups(visibleGroups);
      })
      .catch(() => {
        if (!controller.signal.aborted) setGroups([]);
      });

    return () => controller.abort();
  }, [isAuthenticated, optedOut]);

  if (!isAuthenticated || optedOut || groups.length === 0) return null;

  const handleOptOut = () => {
    setRecoOptedOut(true);
    setOptedOut(true);
    // Opt-out also purges already-collected events server-side.
    void deleteMyRecoEvents().catch(() => {});
  };

  const handleOpenItem = (group, item) => {
    emitRecoEvent(
      {
        type: 'reco_clicked',
        filePath: item.path,
        recoGroup: group.id || item.group,
        recoRank: item.rank,
      },
      { authenticated: true },
    );
    onOpenItem?.({ path: item.path });
  };

  return (
    <section className="recommendations-rail" aria-label="Recommandations pour vous">
      <div className="section-heading-row">
        <div>
          <h2>Recommandations pour vous</h2>
        </div>
        <button
          className="reco-optout-toggle"
          type="button"
          aria-pressed={!optedOut}
          onClick={handleOptOut}
        >
          Recommandations personnalisées · {optedOut ? 'Désactivées' : 'Activées'}
        </button>
      </div>
      {groups.map((group) => (
        <Fragment key={group.id}>
          <h3 className="reco-group-title">{group.title}</h3>
          <div className="reco-group">
            {group.items.map((item, index) => (
              <button
                className="reco-card"
                type="button"
                key={`${item.path}:${index}`}
                onClick={() => handleOpenItem(group, item)}
              >
                <strong className="reco-item-title">{item.title || getName(item.path)}</strong>
                {item.reason && <small className="reco-item-reason">{item.reason}</small>}
              </button>
            ))}
          </div>
        </Fragment>
      ))}
    </section>
  );
}
