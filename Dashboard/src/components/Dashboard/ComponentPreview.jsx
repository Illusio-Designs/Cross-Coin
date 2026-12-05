import { useState } from 'react';
import dynamic from 'next/dynamic';
import { ClipboardList } from 'lucide-react';
import { RiBarChart2Line, RiCoinsLine, RiShoppingBag3Line, RiShoppingCart2Line } from '@remixicon/react';
import { StatCards } from '../application/dashboard/stat-cards';
import { Tab, TabList, TabPanel, Tabs } from '../base/tabs/tabs';
import { Button as BoardButton } from '../base/buttons/button';
import { Input as BoardInput } from '../base/input/input';
import { Announcement } from '../base/announcement/announcement';
import { Avatar } from '../base/avatar/avatar';
import { Chip } from '../base/badges/chip';
import { CloseButton } from '../base/buttons/close-button';
import { Checkbox } from '../base/checkbox/checkbox';
import { Drawer, DrawerHeader } from '../base/drawer/drawer';
import { FileUpload } from '../base/file-upload/file-upload';
import { Popover, PopoverHeader, PopoverTrigger } from '../base/popover/popover';
import { ProgressBar } from '../base/progress/progress';
import { CommandPalette, CommandPaletteItem } from '../base/command-palette/command-palette';
import ActionMenu from '../ui/ActionMenu';
import BrandTags from './BrandTags';
import { AuthCard } from '../application/auth/auth-card';
import ObzusLogo from '../common/ObzusLogo';
import SalesFunnel from '../reports/SalesFunnel';
import {
  Button, DateRangePicker, EmptyState, FilterChips, Modal,
  PageHeader, Pagination, Select, SkeletonRows, StatusPill, Switch, Table,
} from '../ui';
import { showInfoToast } from '../../utils/toast';

const OrdersChart = dynamic(() => import('../application/dashboard/orders-chart-card').then((module) => module.OrdersChartCard));
const RevenueChart = dynamic(() => import('../application/dashboard/revenue-chart-card').then((module) => module.RevenueChartCard));

const KPIS = [
  { icon: RiShoppingBag3Line, label: 'Orders', value: '432', delta: '+12%', deltaColor: 'lime', tone: 'blue' },
  { icon: RiCoinsLine, label: 'Revenue', value: '₹2,58,340', delta: '+16%', deltaColor: 'lime', tone: 'emerald' },
  { icon: RiBarChart2Line, label: 'Conversion rate', value: '3.4%', delta: '+0.4 pts', deltaColor: 'lime', tone: 'purple' },
  { icon: RiShoppingCart2Line, label: 'Average order', value: '₹598', delta: '+4%', deltaColor: 'lime', tone: 'orange' },
];
const FUNNEL = [
  { name: 'Visited the store', value: 12540 },
  { name: 'Viewed a product', value: 8420 },
  { name: 'Added to cart / Buy now', value: 3060 },
  { name: 'Opened checkout', value: 1850 },
  { name: 'Ordered', value: 432 },
];
const ORDERS = [
  { id: 'DEMO-1042', brand: 'Morbix', amount: '₹499.00', status: 'Delivered', tone: 'done' },
  { id: 'DEMO-1041', brand: 'Crosscoin', amount: '₹599.00', status: 'Booked', tone: 'progress' },
  { id: 'DEMO-1040', brand: 'Soxbae', amount: '₹799.00', status: 'To confirm', tone: 'needs' },
  { id: 'DEMO-1039', brand: 'Velmique', amount: '₹899.00', status: 'Booking failed', tone: 'problem' },
];
const BRANDS = ['All brands', ...ORDERS.map((order) => order.brand)].map((label) => ({ label, value: label }));
const COLUMNS = [
  { key: 'id', header: 'Order', accessor: 'id' },
  { key: 'brand', header: 'Brand', accessor: (row) => <BrandTags brands={[{ name: row.brand }]} /> },
  { key: 'amount', header: 'Amount', accessor: 'amount' },
  { key: 'status', header: 'Status', accessor: (row) => <StatusPill tone={row.tone}>{row.status}</StatusPill> },
  { key: 'actions', header: 'Actions', accessor: (row) => (
    <ActionMenu label={`Actions for ${row.id}`} className="order-action-btn" contextMenu
      items={[{ label: 'View sample order', onClick: () => showInfoToast(row.id) }]} />
  ) },
];

function PreviewOrderTable() {
  const [scope, setScope] = useState('all');
  const [brand, setBrand] = useState('All brands');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState([]);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [deliveryDate, setDeliveryDate] = useState('');

  const byBrand = ORDERS.filter((row) => brand === 'All brands' || row.brand === brand);
  const needsAttention = (row) => row.tone === 'needs' || row.tone === 'problem';
  const rows = scope === 'attention' ? byBrand.filter(needsAttention) : byBrand;
  const totalPages = Math.max(1, Math.ceil(rows.length / 2));
  const currentPage = Math.min(page, totalPages);
  const pageRows = rows.slice((currentPage - 1) * 2, currentPage * 2);
  function resetSelection() {
    setPage(1);
    setSelected([]);
  }

  return (
    <section className="boardui-preview-card boardui-preview-stack">
      <h2>Order table</h2>
      <div className="boardui-preview-row">
        <Select label="Brand" options={BRANDS} value={brand} onChange={(value) => { setBrand(value); resetSelection(); }} />
        <DateRangePicker label="Sample date range" startDate={start} endDate={end} onStartChange={setStart} onEndChange={setEnd} />
        <DateRangePicker label="Sample delivery date" single startDate={deliveryDate} onStartChange={setDeliveryDate}
          minDate="2026-12-01" maxDate="2026-12-31" />
      </div>
      <FilterChips ariaLabel="Order status" value={scope} onChange={(value) => { setScope(value); resetSelection(); }}
        items={[
          { value: 'all', label: 'All', count: byBrand.length },
          { value: 'attention', label: 'Needs attention', count: byBrand.filter(needsAttention).length },
        ]}
      />
      <Table columns={COLUMNS} data={pageRows} cardOnMobile selectable selectedRows={selected} onSelectionChange={setSelected} emptyMessage="No orders with these filters." />
      <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={(value) => { setPage(value); setSelected([]); }} />
    </section>
  );
}

export default function ComponentPreview() {
  const [modal, setModal] = useState(false);
  const [alerts, setAlerts] = useState(true);
  const [exampleBrands, setExampleBrands] = useState([]);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const closeModal = () => setModal(false);

  return (
    <div className="boardui-preview">
      <PageHeader title="Component Preview" description="Sample data for reviewing the dashboard in light or dark mode." />
      <Tabs className="boardui-preview-stack">
        <div className="boardui-preview-tabs">
          <TabList aria-label="Component examples">
            <Tab id="analytics">Sales &amp; charts</Tab>
            <Tab id="orders">Orders &amp; filters</Tab>
            <Tab id="controls">Forms &amp; feedback</Tab>
            <Tab id="signin">Sign-in</Tab>
          </TabList>
        </div>
        <TabPanel id="analytics" className="boardui-preview-stack">
          <StatCards variant="footer" stats={KPIS} />
          <div className="boardui-preview-grid">
            <section className="boardui-preview-card">
              <h2>Sales funnel</h2>
              <SalesFunnel stages={FUNNEL} />
            </section>
            <OrdersChart title="Orders by month" />
          </div>
          <RevenueChart title="Revenue by month" />
        </TabPanel>
        <TabPanel id="orders"><PreviewOrderTable /></TabPanel>
        <TabPanel id="controls" className="boardui-preview-grid">
          <section className="boardui-preview-card boardui-preview-stack">
            <h2>Compact actions and selection</h2>
            <div className="boardui-preview-row">
              <BoardButton size="small" onClick={() => setModal(true)}>Get started</BoardButton>
              <BoardButton size="small" variant="secondary" onClick={() => setDrawer(true)}>Continue</BoardButton>
              <BoardButton size="small" variant="ghost" onClick={() => showInfoToast('Done')}>Mark as done</BoardButton>
              <BoardButton size="small" variant="danger" onClick={() => setModal(true)}>Delete</BoardButton>
              <CloseButton size="sm" aria-label="Preview close control" onClick={() => showInfoToast('Closed')} />
            </div>
            <div className="boardui-preview-row">
              <Checkbox size="sm">Select</Checkbox>
              <Checkbox size="sm" defaultSelected>Selected</Checkbox>
              <Checkbox size="sm" isIndeterminate>Partial</Checkbox>
              <Checkbox size="sm" isDisabled>Disabled</Checkbox>
            </div>
            <div className="boardui-preview-row">
              <Chip color="lime">Delivered</Chip>
              <Chip color="blue">Booked</Chip>
              <Chip color="rose">Booking failed</Chip>
            </div>
          </section>
          <section className="boardui-preview-card boardui-preview-stack">
            <h2>Form controls</h2>
            <BoardInput label="Label" placeholder="Enter a label" hint="Example field" />
            <Select label="Search brands" multiple searchable clearable options={BRANDS.slice(1)}
              value={exampleBrands} onChange={setExampleBrands} placeholder="Pick brands" />
            <Switch label="Order notifications" checked={alerts} onChange={setAlerts} />
            <div className="boardui-preview-row">
              <BoardButton onClick={() => showInfoToast('Preview notification')}>Show notification</BoardButton>
              <BoardButton variant="secondary" onClick={() => setModal(true)}>Open dialog</BoardButton>
              <BoardButton variant="secondary" onClick={() => setDrawer(true)}>Open drawer</BoardButton>
              <BoardButton variant="secondary" onClick={() => setPalette(true)}>Open sample command palette</BoardButton>
              <PopoverTrigger>
                <BoardButton variant="secondary">Open popover</BoardButton>
                <Popover aria-label="Order notes"><PopoverHeader title="Order notes" description="Staff can add notes to an order." /></Popover>
              </PopoverTrigger>
              <BoardButton variant="danger" disabled>Delete</BoardButton>
            </div>
          </section>
          <section className="boardui-preview-card boardui-preview-stack">
            <h2>File upload and progress</h2>
            <FileUpload label="Load sample file" allowedExtensions={['png', 'jpg', 'jpeg', 'webp']} maxBytes={5 * 1024 * 1024}
              upload={async (file, reportProgress) => {
                await file.arrayBuffer();
                reportProgress(100);
              }} />
            <p>This preview reads the file on your device.</p>
            <ProgressBar data-boardui-component="" label="Example progress" value={65} />
          </section>
          <section className="boardui-preview-card boardui-preview-stack">
            <h2>Avatars and announcements</h2>
            <div className="boardui-preview-row">
              <Avatar initials="MX" color="blue" />
              <Avatar initials="CC" color="lime" />
              <Avatar initials="SB" color="pink" />
            </div>
            <Announcement title="Order alerts" description="New orders appear in the notification menu." dismissible />
          </section>
          <section className="boardui-preview-card boardui-preview-stack">
            <h2>Loading &amp; empty states</h2>
            <SkeletonRows rows={2} />
            <EmptyState icon={<ClipboardList size={20} />} title="No orders to review" description="New orders will appear here." compact />
          </section>
        </TabPanel>
        <TabPanel id="signin">
          <AuthCard
            logo={<ObzusLogo className="boardui-signin-logo" height={26} />}
            title="Sign-in preview"
            description="This sample form uses no account service."
            headingLevel={2}
            providers={[]}
            hideRemember
            hideSwitch
            forgotPassword={<Button variant="quiet" size="sm" onClick={() => showInfoToast('Password reset preview')}>Forgot password?</Button>}
            onSubmit={() => showInfoToast('Sign-in preview submitted')}
          />
        </TabPanel>
      </Tabs>
      <Modal
        title="Review sample order"
        isOpen={modal}
        onClose={closeModal}
        footer={<Button onClick={closeModal}>Done</Button>}
      >
        <p>DEMO-1042 · Morbix · ₹499.00</p>
      </Modal>
      <Drawer isOpen={drawer} onOpenChange={setDrawer} placement="start" aria-label="Sample drawer">
        <DrawerHeader title="Sample drawer" />
        <div className="p-4">DEMO-1042 · Morbix</div>
      </Drawer>
      <CommandPalette isOpen={palette} onOpenChange={setPalette} shortcut={false} aria-label="Sample command palette"
        onAction={(id) => showInfoToast(String(id))}>
        {ORDERS.map(({ id }) => <CommandPaletteItem key={id} id={id}>{id}</CommandPaletteItem>)}
      </CommandPalette>
    </div>
  );
}
