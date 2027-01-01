import { FiArrowUp, FiDownload, FiExternalLink, FiHeart } from 'react-icons/fi';
import { ABOUT_SITE_URL, BUCKET_URL, PRESENTATION_SITE_URL } from '../config';

export default function Footer({ onOpenDownload }) {
  return (
    <footer className="site-footer" id="about">
      <div className="footer-top">
        <div className="footer-brand-block">
          <img src="/assets/centrale-lyon-enise.webp" alt="Centrale Lyon ENISE" />
          <p>Tes cours, TD, annales et ressources au même endroit. Compte optionnel pour synchroniser tes favoris et annotations.</p>
        </div>
        <div className="footer-partnership">
          <span>Un pont académique</span>
          <div>
            <img src="/assets/enspy.png" alt="ENSPY" />
            <i aria-hidden="true" />
            <img src="/assets/cameroon-flag.svg" alt="Cameroun" />
          </div>
          <p>ENSPY · Yaoundé &nbsp;—&nbsp; Centrale Lyon ENISE · Saint-Étienne</p>
        </div>
        <div className="footer-links">
          <span>Ressources</span>
          {onOpenDownload && (
            <button type="button" className="footer-download-link" onClick={onOpenDownload}>
              Application Win · Mac · Mobile <FiDownload aria-hidden="true" />
            </button>
          )}
          <a href={PRESENTATION_SITE_URL} target="_blank" rel="noopener noreferrer">Présentation <FiExternalLink aria-hidden="true" /></a>
          <a href={ABOUT_SITE_URL} target="_blank" rel="noopener noreferrer">À propos <FiExternalLink aria-hidden="true" /></a>
          <a href={BUCKET_URL} target="_blank" rel="noopener noreferrer">Source des documents <FiExternalLink aria-hidden="true" /></a>
          <a href="https://www.ec-lyon.fr/" target="_blank" rel="noopener noreferrer">Centrale Lyon <FiExternalLink aria-hidden="true" /></a>
          <a href="https://polytechnique.cm/" target="_blank" rel="noopener noreferrer">ENSPY <FiExternalLink aria-hidden="true" /></a>
        </div>
      </div>
      <div className="footer-bottom">
        <p>Projet étudiant indépendant et non officiel. Les marques et documents appartiennent à leurs ayants droit.</p>
        <span>Fait avec <FiHeart aria-label="soin" /> entre le Cameroun et la France.</span>
        <button type="button" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
          Haut de page <FiArrowUp aria-hidden="true" />
        </button>
      </div>
      <span className="footer-stripe" aria-hidden="true"><i /><i /><i /></span>
    </footer>
  );
}
