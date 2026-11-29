import type { Impl } from "../ctx";
import { AccordionImpl, AlertImpl, BadgeImpl, CardImpl, Desc, H1, H2, H3, ItemImpl, KbdImpl, LabelImpl, ListImpl, ProgressImpl, Stat, TabsImpl, Text } from "./basic";
import { CrumbImpl, DialogImpl, DrawerImpl, EmptyImpl, MenuImpl, PaginateImpl, ResizableImpl, SpinnerImpl, TitleImpl, ToastImpl, TooltipImpl } from "./clapboard";
import { ChartImpl, ClapboardLinkImpl, CodeImpl, FileImpl, ImageImpl, TableImpl } from "./data";
import { ButtonImpl, CalendarImpl, CheckboxImpl, InputImpl, OptionsImpl, SelectImpl, SliderImpl, SwitchImpl } from "./inputs";

/** How each component of the catalog is drawn, by name. */
export const IMPLS: Record<string, Impl> = {
  Card: CardImpl,
  H1,
  H2,
  H3,
  Desc,
  Text,
  Button: ButtonImpl,
  Input: InputImpl,
  Select: SelectImpl,
  Checkbox: CheckboxImpl,
  Switch: SwitchImpl,
  Slider: SliderImpl,
  Options: OptionsImpl,
  Label: LabelImpl,
  Accordion: AccordionImpl,
  Tabs: TabsImpl,
  Progress: ProgressImpl,
  Kbd: KbdImpl,
  Code: CodeImpl,
  Chart: ChartImpl,
  Table: TableImpl,
  Calendar: CalendarImpl,
  Badge: BadgeImpl,
  List: ListImpl,
  Item: ItemImpl,
  Image: ImageImpl,
  Stat,
  Alert: AlertImpl,
  ClapboardLink: ClapboardLinkImpl,
  File: FileImpl,
  // Only a Clapboard may use these; the checker refuses them in a reply.
  Title: TitleImpl,
  Menu: MenuImpl,
  Crumb: CrumbImpl,
  Drawer: DrawerImpl,
  Dialog: DialogImpl,
  Toast: ToastImpl,
  Tooltip: TooltipImpl,
  Paginate: PaginateImpl,
  Spinner: SpinnerImpl,
  Resizable: ResizableImpl,
  Empty: EmptyImpl,
};
