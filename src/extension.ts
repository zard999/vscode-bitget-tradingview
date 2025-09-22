import * as vscode from 'vscode';
import axios from 'axios';

interface PriceData {
  price: string;
  timestamp: number;
}

let statusBarStartButton: vscode.StatusBarItem;
let isMonitoring = false;
let statusBarItems: Map<string, vscode.StatusBarItem> = new Map();
let priceData: Map<string, PriceData> = new Map();
let abbrLib: Map<string, string> = new Map();
// 
let carouselIntervalId: NodeJS.Timeout | null = null;
// 定时器
let pingInterval: NodeJS.Timeout | null = null;

let currentCarouselIndex = 0;
let currentPair = "";

export function activate(context: vscode.ExtensionContext) {
  console.log('Bitget Tradingview Extension is now active!');

  // 只创建状态栏按钮
  statusBarStartButton = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarStartButton.text = "$(play) Bitget";
  statusBarStartButton.tooltip = "点击开始监控 Bitget 价格";
  statusBarStartButton.command = 'bitget-tradingview.toggleMonitoring';
  statusBarStartButton.show();

  // 注册命令
  let toggleCommand = vscode.commands.registerCommand('bitget-tradingview.toggleMonitoring', () => {
    if (isMonitoring) {
      stopMonitoring();
    } else {
      startMonitoring();
    }
  });
  context.subscriptions.push(statusBarStartButton, toggleCommand);
}

async function startMonitoring() {
  console.log('Bitget Tradingview startMonitoring!');
  if (isMonitoring) { return; }

  isMonitoring = true;
  statusBarStartButton.text = "$(stop) Bitget";
  statusBarStartButton.tooltip = "点击停止监控";

  // 初始化监控逻辑
  initializeExtension();
}

function stopMonitoring() {
  if (!isMonitoring) { return; }

  isMonitoring = false;
  statusBarStartButton.text = "$(play) Bitget";
  statusBarStartButton.tooltip = "点击开始监控 Bitget 价格";

  clearExistingSetup();
}

async function initializeExtension() {
  clearExistingSetup();
  const config = getConfig();
  abbrLib = makeAbbrLib(config);
  await setupStatusBarItems(config);
  await refreshPrices();
  setupInterval();
}

function makeAbbrLib(config: { pairs: string[], abbreviation: string }): Map<string, string> {
  // 创建一个新的Map而不是修改全局变量
  let resultAbbrLib = new Map<string, string>();

  // 提前返回空Map如果abbreviation不是enable
  if (config.abbreviation !== 'enable') {
    return resultAbbrLib;
  }

  // 创建初始缩写Map
  const createInitialAbbrs = (pairs: string[]): Map<string, string> => {
    return new Map(
      pairs.map(pair => [pair, pair.split('-')[0]])
    );
  };

  // 检查缩写是否有重复
  const hasUniqueAbbrs = (abbrMap: Map<string, string>): boolean => {
    const abbrs = [...abbrMap.values()];
    return new Set(abbrs).size === abbrs.length;
  };

  // 第一次尝试：使用简单的首段缩写
  const firstAttemptAbbrs = createInitialAbbrs(config.pairs);
  if (hasUniqueAbbrs(firstAttemptAbbrs)) {
    return firstAttemptAbbrs;
  }

  // 第二次尝试：为SWAP结尾的添加-S后缀
  const secondAttemptAbbrs = new Map(
    [...firstAttemptAbbrs].map(([pair, abbr]) => {
      const hasConflict = [...firstAttemptAbbrs].some(
        ([otherPair, otherAbbr]) =>
          otherPair !== pair &&
          otherAbbr === abbr
      );

      if (hasConflict && pair.endsWith('-SWAP')) {
        return [pair, `${abbr}-S`];
      }
      return [pair, abbr];
    })
  );

  if (hasUniqueAbbrs(secondAttemptAbbrs)) {
    return secondAttemptAbbrs;
  }

  // 如果所有尝试都失败，记录错误并返回空Map
  console.error('Error cannot abbreviate:', config.pairs);
  return resultAbbrLib;
}

function getConfig() {
  const config = vscode.workspace.getConfiguration('bitgetTradingview');
  return {
    pairs: config.get<string[]>('pairs', ["BTCUSDT", "ETHUSDT"]),
    displayMode: config.get<'row' | 'carousel'>('displayMode', 'row'),
    carouselInterval: config.get<number>('carouselInterval', 5000),
    abbreviation: config.get<'enable' | 'disable'>('abbreviation', 'disable')
  };
}

function clearExistingSetup() {
  if (carouselIntervalId) {
    clearInterval(carouselIntervalId);
    carouselIntervalId = null;
  }
  if (pingInterval) {
    clearInterval(pingInterval);
    pingInterval = null;
  }
  statusBarItems.forEach(item => item.dispose());
  statusBarItems.clear();
  priceData.clear();
}

async function setupStatusBarItems(config: { pairs: string[], displayMode: string, carouselInterval: number }) {
  if (config.displayMode === 'row') {
    config.pairs.forEach((pair) => {
      const item = createStatusBarItem(pair);
      statusBarItems.set(pair, item);
    });
  } else {
    currentCarouselIndex = 0;
    currentPair = config.pairs[0];
    const item = createStatusBarItem(currentPair);
    statusBarItems.set(currentPair, item);

    carouselIntervalId = setInterval(() => {
      rotateCarousel(config.pairs);
    }, config.carouselInterval);
  }
}

function createStatusBarItem(pair: string): vscode.StatusBarItem {
  const abbrPair = abbrLib.get(pair)
  if (abbrPair) {
    pair = abbrPair;
  }

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  item.text = `$(sync~spin) ${pair}`;
  item.show();
  return item;
}

function rotateCarousel(pairs: string[]) {
  if (pairs.length === 0) {
    return;
  }

  const oldPair = currentPair;
  currentCarouselIndex = (currentCarouselIndex + 1) % pairs.length;
  currentPair = pairs[currentCarouselIndex];


  let item = statusBarItems.get(oldPair);
  if (!item) {
    item = createStatusBarItem(currentPair);
    return;
  }

  statusBarItems.clear();
  statusBarItems.set(currentPair, item);
  updateStatusBarItem(currentPair);
}

async function refreshPrices() {
  const config = getConfig();
  console.log('Refreshing prices for pairs:', config);
  try {
    // 获取所有交易对的最新价格
    const response = await axios.get('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES');
    // const responses = await Promise.all(
    //   config.pairs.map(pair =>
    //     axios.get(`https://api.bitget.com/api/v2/mix/market/ticker?productType=USDT-FUTURES&symbol=${pair}`)
    //   )
    // );
    console.log('Fetched prices response:', response.data);
    const datas = response.data.data.filter((item: any) => config.pairs.includes(item.symbol));
    datas.forEach((data: any) => { 
      priceData.set(data.symbol, {
        price: data.lastPr,
        timestamp: parseInt(data.ts),
      });
      console.log('Fetched price for', data, priceData);
      updateStatusBarItem(data.symbol);
    });
  } catch (error) {
    console.error('Error fetching prices:', error);
  }
}

function updateStatusBarItem(pair: string) {
  const data = priceData.get(pair);
  const item = statusBarItems.get(pair);
  if (!data || !item) {
    return;
  }

  const abbrPair = abbrLib.get(pair)
  if (abbrPair) {
    pair = abbrPair;
  }

  const priceStr = data.price;
  item.text = `${pair}: ${priceStr}`;
  item.tooltip = `Last updated: ${new Date(data.timestamp).toLocaleTimeString()}`;
}

function setupInterval() {
  const config = getConfig();
  // Clear existing ping interval if any
  if (pingInterval) {
    clearInterval(pingInterval);
  }

  // Setup new ping interval
  // 每2秒发送一次ping消息
  pingInterval = setInterval(() => {
    refreshPrices();
  }, config.carouselInterval || 2000);
}
export function deactivate() {
  stopMonitoring();
  if (statusBarStartButton) {
    statusBarStartButton.dispose();
  }
}
