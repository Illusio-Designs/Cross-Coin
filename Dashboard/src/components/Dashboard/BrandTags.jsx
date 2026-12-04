import { Tag, TagGroup } from '../base/tag-group/tag-group';

export default function BrandTags({ brands = [] }) {
  if (!brands?.length) return <span className="sl-na">—</span>;

  return (
    <TagGroup size="small" aria-label="Brands" data-boardui-component="">
      {brands.map((brand, index) => {
        const name = brand.display_name || brand.name;
        const key = brand.id ?? index;
        return (
          <Tag key={key} id={String(key)} textValue={name} color="neutral" className="brand-tag">
            <span className="brand-tag-dot" aria-hidden="true"
              style={{ backgroundColor: brand.primary_color || 'var(--ds-color-text)' }} />
            {name}
          </Tag>
        );
      })}
    </TagGroup>
  );
}
