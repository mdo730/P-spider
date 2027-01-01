import { PropsWithChildren, ReactNode, createContext, useContext } from 'react';
import { SettingFilled } from '@ant-design/icons';
import { SETTINGS_SECTIONS, type SettingsSection } from '../../content/settings-search';

export interface SectionProps extends PropsWithChildren {
  name: SettingsSection;
  titleIcon?: ReactNode;
}

const context = createContext({ name: '' });
export const SettingsTabContext = createContext<string | null>(null);

export const Section: React.FC<SectionProps> = ({ name, children, titleIcon = <SettingFilled /> }) => {
  // 有分组上下文时，只显示当前分组下的区块
  const tab = useContext(SettingsTabContext);
  const { title, group } = SETTINGS_SECTIONS[name];
  if (tab && group !== tab) {
    return null;
  }
  return (
    <context.Provider value={{ name }}>
      <section
        className="mb-4 bg-app-surface p-4 border-[1px] rounded-md"
        data-settings-section={name}
        aria-label={title}
      >
        <h2 className="font-bold text-xl mb-4 flex items-center">
          <span className="text-ant-color-primary transform translate-y-[1px]" aria-hidden>
            {titleIcon}
          </span>
          <span className="ml-2">{title}</span>
        </h2>
        {children}
      </section>
    </context.Provider>
  );
};

export function useSectionContext() {
  return useContext(context);
}
