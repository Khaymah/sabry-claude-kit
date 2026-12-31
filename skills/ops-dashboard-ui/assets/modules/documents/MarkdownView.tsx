import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { renderMarkdown } from './markdown';
import './markdown.css';

export function MarkdownView({ content, reveal, onDoubleClick }: { content: string; reveal?: (text: string) => string; onDoubleClick?: () => void }) {
  const { i18n } = useTranslation();
  const html = useMemo(() => {
    const rendered = i18n.language ? renderMarkdown(content) : '';
    return reveal ? reveal(rendered) : rendered;
  }, [content, reveal, i18n.language]);
  return <div className="file-md" onDoubleClick={onDoubleClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
