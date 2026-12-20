import type { CSSProperties } from 'react';
import { THEME_MAP } from '../constants';
import type { Project } from '../types';

interface CoverArtProps {
  project: Pick<Project, 'title' | 'genre' | 'coverTheme' | 'coverAsset' | 'aspectRatio'>;
  className?: string;
  showMeta?: boolean;
  index?: number;
}

export function CoverArt({ project, className = '', showMeta = true, index = 0 }: CoverArtProps) {
  const p = THEME_MAP[project.coverTheme] || THEME_MAP.midnight;
  const style = { '--ca': p.a, '--cb': p.b, '--cc': p.c, '--cd': p.d, '--ci': p.ink } as CSSProperties;
  const landscape = ['16:9', '21:9'].includes(project.aspectRatio) && !className.includes('force-portrait');
  return (
    <div className={`cover-art ${landscape ? 'is-landscape' : ''} ${className}`} style={style}>
      {project.coverAsset ? (
        <img className="cover-photo" src={project.coverAsset} alt="" loading="lazy"/>
      ) : (
        <div className="cover-decor" aria-hidden="true">
          <span className="decor-orb"/><span className="decor-orb orb-two"/>
          <span className="decor-line l1"/><span className="decor-line l2"/><span className="decor-line l3"/>
          <span className="decor-frame"/>
        </div>
      )}
      <div className="cover-wash"/>
      <div className="cover-grid" aria-hidden="true"/>
      <div className="cover-top">
        <span>MUGUANG ORIGINAL</span>
        <i/>
      </div>
      <div className="cover-side">SHOT · STORY · SOUL</div>
      <div className="cover-bottom">
        <h3>{project.title}</h3>
        {showMeta && (
          <div className="cover-meta">
            <span>{project.genre || '原创短剧'}</span>
            <b>{project.aspectRatio || '9:16'}</b>
          </div>
        )}
      </div>
      <div className="cover-no">{String((index % 9) + 1).padStart(2, '0')}</div>
    </div>
  );
}
